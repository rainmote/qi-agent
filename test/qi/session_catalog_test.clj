(ns qi.session-catalog-test
  (:require [babashka.fs :as fs]
            [cheshire.core :as json]
            [clojure.string :as str]
            [clojure.test :refer [deftest is testing]]
            [qi.command :as command]
            [qi.kernel :as kernel]
            [qi.plugin :as plugin]
            [qi.plugins.session-catalog :as catalog])
  (:import [java.util.concurrent CountDownLatch TimeUnit]))

(defn- event [at type data]
  (str (json/generate-string {:at at :type type :data data}) "\n"))

(defn- start [at id]
  (event at "session/start" {:session_id id}))

(defn- catalog-spec [dir]
  {:ns 'qi.plugins.session-catalog :config {:directory (str dir)}})

(defmacro ^:private with-catalog [[service dir] & body]
  `(let [ctx# (plugin/boot! {:plugins [(catalog-spec ~dir)]})]
     (try
       (let [~service (kernel/require-service ctx# :session/catalog)] ~@body)
       (finally (kernel/dispose-all! ctx#)))))

;; Each fixture has one directory. Count scan calls separately from JSON parsing,
;; including requests that find no files, regardless of how traversal is streamed.
(defmacro ^:private observing-walks [before-walk & body]
  `(let [scan# (var-get #'catalog/scan)]
     (with-redefs [catalog/scan (fn [& args#] ~before-walk (apply scan# args#))]
       ~@body)))

(deftest catalog-defers-discovery-until-the-first-request
  (doseq [op [:list :find :refresh!]]
    (testing (str "first request " op)
      (fs/with-temp-dir [dir {}]
        (let [walks (atom 0)
              file (fs/file dir "one.jsonl")]
          (spit file (start "01" "old"))
          (observing-walks (swap! walks inc)
            (with-catalog [svc dir]
              (is (= [(str dir)] (:directories svc) [(:directory svc)]))
              (is (zero? @walks))
              (spit file (start "02" "new"))
              (let [entries (if (= op :find) [((:find svc) "new")] ((op svc)))]
                (is (= ["new"] (mapv :session-id entries)))
                (is (= entries ((:list svc))))
                (is (= (first entries) ((:find svc) "new")))
                (is (nil? ((:find svc) "old")))
                (is (= 1 @walks))
                (spit (fs/file dir "two.jsonl") (start "03" "later"))
                (is (= entries ((:list svc))))
                (is (nil? ((:find svc) "later")))
                (is (= ["later" "new"] (mapv :session-id ((:refresh! svc)))))
                (is (= "later" (:session-id ((:find svc) "later"))))
                (is (= 2 @walks))))))))))

(deftest empty-catalog-is-a-loaded-snapshot
  (fs/with-temp-dir [dir {}]
    (with-catalog [svc dir]
      (let [walks (atom 0)]
        (observing-walks (swap! walks inc)
          (is (nil? ((:find svc) "missing")))
          (is (= [] ((:list svc))))
          (is (= 1 @walks))
          (spit (fs/file dir "new.jsonl") (start "01" "added"))
          (is (= ["added"] (mapv :session-id ((:refresh! svc)))))
          (is (= 2 @walks)))))))

(deftest concurrent-first-list-and-find-share-one-walk
  (fs/with-temp-dir [dir {}]
    (with-catalog [svc dir]
      (spit (fs/file dir "one.jsonl") (start "01" "one"))
      (let [walks (atom 0)
            requests (take 6 (cycle [:find :list]))
            ready (CountDownLatch. (count requests))
            ;; Hold the first traversal until all readers have been dispatched.
            await-readers! (fn []
                             (swap! walks inc)
                             (when-not (.await ready 5 TimeUnit/SECONDS)
                               (throw (ex-info "Readers failed to start" {}))))]
        (observing-walks (await-readers!)
          (let [readers (mapv (fn [op]
                                (future
                                  (.countDown ready)
                                  (if (= op :find) ((:find svc) "one") (first ((:list svc))))))
                              requests)]
            (try
              (let [results (mapv #(deref % 5000 ::timeout) readers)]
                (is (= "one" (:session-id (first results))))
                (is (apply = results))
                (is (= 1 @walks)))
              (finally (doseq [reader readers] (future-cancel reader))))))))))

(deftest failed-discovery-can-retry-and-failed-refresh-preserves-last-snapshot
  (fs/with-temp-dir [dir {}]
    (with-catalog [svc dir]
      (let [file (fs/file dir "log.jsonl")
            fail! #(throw (java.io.IOException. "injected directory failure"))]
        (spit file (start "01" "one"))
        (observing-walks (fail!)
          (is (thrown-with-msg? Exception #"injected directory failure" ((:find svc) "one"))))
        (let [snapshot ((:list svc))]
          (is (= ["one"] (mapv :session-id snapshot)))
          (spit file (start "02" "second"))
          (observing-walks (fail!)
            (is (thrown-with-msg? Exception #"injected directory failure" ((:refresh! svc)))))
          (is (= snapshot ((:list svc))))
          (is (= (first snapshot) ((:find svc) "one")))
          (is (= ["second"] (mapv :session-id ((:refresh! svc)))))
          (is (nil? ((:find svc) "one"))))))))

(deftest refresh-never-reparses-unchanged-logs
  (fs/with-temp-dir [dir {}]
    (let [stable (start "01" "stable")
          changing (fs/file dir "changing.jsonl")
          parsed (atom [])
          parse json/parse-string]
      (spit (fs/file dir "stable.jsonl") stable)
      (spit changing (start "02" "changing"))
      (with-redefs [json/parse-string (fn [line & args]
                                        (swap! parsed conj line)
                                        (apply parse line args))]
        (with-catalog [svc dir]
          (is (empty? @parsed))
          (let [initial ((:list svc))]
            (is (= ["changing" "stable"] (mapv :session-id initial)))
            (is (= 2 (count @parsed)))
            (reset! parsed [])
            (is (= initial ((:refresh! svc))))
            (is (empty? @parsed))
            (reset! parsed [])
            (spit changing (event "03" "session/name" {:name "edited"}) :append true)
            (is (= "edited" (:name (first ((:refresh! svc))))))
            (is (seq @parsed))
            (is (not-any? #{(str/trim-newline stable)} @parsed))
            (reset! parsed [])
            ((:refresh! svc))
            (is (empty? @parsed))))))))

(defn- check-refresh! [svc dir expected]
  (let [entries ((:refresh! svc))]
    (is (= expected entries))
    ;; A new plugin has no previous file state. Check every field and ordering.
    (with-catalog [fresh dir] (is (= ((:list fresh)) entries)))
    (is (= entries ((:list svc))))
    (doseq [entry expected]
      (is (= entry ((:find svc) (:session-id entry)))))))

(deftest append-during-refresh-keeps-other-logs-current-and-converges
  (fs/with-temp-dir [dir {}]
    (let [live (fs/file dir "live.jsonl")
          other (fs/file dir "other.jsonl")
          trigger (event "04" "message" {:message {:role "user" :content "first"}})
          appended (event "06" "message" {:message {:role "assistant" :content "second"}})
          wrote? (atom false)
          parse json/parse-string]
      (spit (fs/file dir "stable.jsonl") (start "01" "stable"))
      (spit other (start "02" "other"))
      (spit live (start "03" "live"))
      (with-catalog [svc dir]
        (let [[original peer stable] ((:list svc))
              renamed (assoc peer :name "renamed" :event-count 2 :updated-at "05")
              settled (assoc original :event-count 3 :message-count 2 :updated-at "06")
              peers #(filterv (fn [entry] (not= "live" (:session-id entry))) %)]
          (is (= ["live" "other" "stable"] (mapv :session-id [original peer stable])))
          (spit live trigger :append true)
          (spit other (event "05" "session/name" {:name "renamed"}) :append true)
          ;; Append exactly once inside the live read, independent of traversal order or retries.
          (with-redefs [json/parse-string
                        (fn [line & args]
                          (when (and (= line (str/trim-newline trigger))
                                     (compare-and-set! wrote? false true))
                            (spit live appended :append true))
                          (apply parse line args))]
            (is (= [renamed stable]
                   (try (peers ((:refresh! svc)))
                        (catch Exception error (ex-message error))))))
          (is @wrote?)
          (is (= [renamed stable] (peers ((:list svc)))))
          (is (= renamed ((:find svc) "other")))
          (is (= stable ((:find svc) "stable")))
          (check-refresh! svc dir [settled renamed stable]))))))

(deftest refresh-matches-full-discovery-across-log-and-link-changes
  (fs/with-temp-dir [root {}]
    (let [dir (fs/create-dirs (fs/path root "logs"))
          file (fs/file (fs/create-dirs (fs/path dir "nested")) "history.jsonl")
          other (fs/file dir "other.jsonl")
          base {:session-id "old" :parent-session-id nil :path (str file)
                :name nil :label nil :event-count 1 :message-count 0 :updated-at "01"}
          fixed (assoc base :session-id "fixed" :path (str other) :updated-at "02")
          fork (event "06" "session/fork" {:session_id "child" :parent_session_id "old"})]
      (spit file (start "01" "old"))
      (spit other (start "02" "fixed"))
      (spit (fs/file dir "ignored.txt") (start "09" "ignored"))
      (with-catalog [svc dir]
        (is (= [fixed base] ((:list svc))))
        (testing "append, malformed lines and a fork split across refreshes"
          (spit file (str "\n{broken\n" (event "03" "session/name" {:name "历史"})
                          (event "04" "session/label" {:label "saved"})
                          (event "05" "message" {:message {:role "user" :content "hello"}})
                          (subs fork 0 12)) :append true)
          (let [updated (assoc base :name "历史" :label "saved" :message-count 1
                               :event-count 4 :updated-at "05")]
            (check-refresh! svc dir [updated fixed])
            (spit file (subs fork 12) :append true)
            (check-refresh! svc dir [(assoc updated :session-id "child" :parent-session-id "old"
                                            :event-count 5 :updated-at "06") fixed])
            (is (nil? ((:find svc) "old")))))
        (testing "truncation clears inherited metadata"
          (spit file (start "01" "old"))
          (fs/set-last-modified-time file 1700000000000)
          (check-refresh! svc dir [fixed base])
          (is (nil? ((:find svc) "child"))))
        (testing "same-length rewrite in place with a different mtime"
          (spit file (start "01" "alt"))
          (fs/set-last-modified-time file 1700000010000)
          (check-refresh! svc dir [fixed (assoc base :session-id "alt")])
          (is (nil? ((:find svc) "old"))))
        (testing "atomic replacement with identical length and mtime"
          (let [replacement (fs/file dir "replacement.tmp")]
            (spit replacement (start "01" "new"))
            (fs/set-last-modified-time replacement (fs/last-modified-time file))
            (is (= (fs/size file) (fs/size replacement)))
            (fs/move replacement file {:replace-existing true :atomic-move true})
            (check-refresh! svc dir [fixed (assoc base :session-id "new")])
            (is (nil? ((:find svc) "alt")))
            (is (nil? ((:find svc) "old")))))
        (testing "a cached path becomes a symlink and another file disappears"
          (let [outside (fs/create-dirs (fs/path root "outside"))
                target (fs/file outside "external.jsonl")]
            (spit target (start "10" "external"))
            (fs/delete file)
            (fs/create-sym-link file target)
            (fs/create-sym-link (fs/path dir "escape") outside)
            (fs/create-sym-link (fs/path dir "broken.jsonl") (fs/path root "missing"))
            (check-refresh! svc dir [fixed])
            (is (nil? ((:find svc) "new")))
            (is (nil? ((:find svc) "external")))
            (fs/delete other)
            (check-refresh! svc dir [])))))))

(deftest current-session-recovers-before-catalog-discovery
  (fs/with-temp-dir [dir {}]
    (let [path (fs/file dir "current.jsonl")
          message {:role "user" :content "resume me"}
          walks (atom 0)]
      (spit path (str (start "01" "current") (event "02" "agent/run/start" {:run-id "r"})
                      (event "03" "message" {:message message})))
      (spit (fs/file dir "unrelated.jsonl") (start "04" "other"))
      (observing-walks (swap! walks inc)
        (let [ctx (plugin/boot! {:plugins [{:ns 'qi.plugins.session :config {:path (str path)}}
                                           (catalog-spec dir) {:ns 'qi.plugins.mock}
                                           {:ns 'qi.plugins.runtime}]})]
          (try
            (let [store (kernel/require-service ctx :session/store)
                  svc (kernel/require-service ctx :session/catalog)
                  terminal (last ((:events store)))]
              (is (= "current" (:session-id store)))
              (is (= [message] ((:messages store))))
              (is (= "agent/run/end" (:type terminal)))
              (is (= {:run-id "r" :status :uncertain :reason :restored :verification :not-run}
                     (select-keys (:data terminal) [:run-id :status :reason :verification])))
              (is (zero? @walks))
              (is (= 4 (:event-count ((:find svc) "current"))))
              ((:name! store) "resumed")
              (let [result (command/dispatch! ctx "/sessions")]
                (is (= :session-selector (:ui result)))
                (is (= "resumed" (:name (first (:output result)))))
                (is (= 2 @walks))))
            (finally (kernel/dispose-all! ctx))))))))
