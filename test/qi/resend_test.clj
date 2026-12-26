(ns qi.resend-test
  (:require [babashka.fs :as fs]
            [babashka.process :as process]
            [clojure.test :refer [deftest is]]
            [qi.kernel :as kernel]
            [qi.generation :as generation]
            [qi.instruction-changes :as changes]
            [qi.plugin :as plugin]))

(defn boot [path trusted]
  (plugin/boot! {:plugins [{:ns 'qi.plugins.session :config {:path path}}
                           {:ns 'qi.plugins.trust :config {:trusted trusted}}
                           {:ns 'qi.plugins.mock :config {:responses [{:message {:role "assistant" :content "done"} :finish-reason "stop"}]}}
                           {:ns 'qi.plugins.runtime}
                           {:ns 'qi.plugins.remote-registry}
                           {:ns 'qi.plugins.remote-api}]}))

(defn seed [store id kind message terminal]
  (let [item {:id id :kind kind :message message}
        append! (:append! store)]
    (append! "queue/added" item)
    (when terminal (append! terminal (assoc item :reason :aborted)))
    {:message message :resend {:session_id (:session-id store) :generation "initial" :queue_id id :confirmed true}}))

(defn rpc [ctx] (:invoke! (kernel/service ctx :remote/registry)))
(defn attempt [call params]
  (try (call "turn.submit" params) (catch Exception _ nil)))

(deftest concurrent-resend-and-reopen
  (let [dir (fs/create-temp-dir) path (str (fs/path dir "s.jsonl"))]
    (try
      (let [ctx (boot path true) call (rpc ctx)
            params (seed (kernel/service ctx :session/store) "q" :follow-up "exact" "queue/discarded")
            gate (promise)
            tabs (mapv (fn [_] (future @gate (attempt call params))) (range 2))]
        (try
          (deliver gate true)
          (is (= 1 (count (filter :accepted (mapv deref tabs)))))
          (dotimes [_ 100] (when-not (= :idle (:phase (call "turn.state" {}))) (Thread/sleep 5)))
          (is (nil? (attempt call params)))
          (finally (kernel/dispose-all! ctx)))
        (let [ctx (boot path true) call (rpc ctx)]
          (try
            (is (nil? (attempt call params)))
            (let [events (:events (call "session.snapshot" {}))
                  starts (filter #(= "agent/run/start" (:type %)) events)]
              (is (= 1 (count starts)))
              (is (= "q" (get-in (first starts) [:data :resend :queue_id])))
              (is (= ["exact"] (keep #(when (= "user" (get-in % [:data :message :role])) (get-in % [:data :message :content])) events))))
            (finally (kernel/dispose-all! ctx)))))
      (finally (fs/delete-tree dir)))))

(deftest crash-on-each-fsync-never-replays
  (doseq [boundary ["queue/resend-pending" "agent/run/start"]]
    (let [dir (fs/create-temp-dir) path (str (fs/path dir "s.jsonl"))]
      (try
        (let [child (process/shell {:out :string :err :string :continue true}
                                   "bb" (str "-Duser.home=" dir) "-cp" "src:plugins:test"
                                   "test/fixtures/resend-crash.clj" path boundary)]
          (is (= 75 (:exit child)) (:err child)))
        (dotimes [_ 2]
          (let [ctx (boot path true) call (rpc ctx)]
            (try
              (let [events (:events (call "session.snapshot" {}))
                    of-type #(filter (fn [e] (= % (:type e))) events)
                    pending (of-type "queue/resend-pending")
                    identity (get-in (first pending) [:data :resend])]
                (is (= 1 (count pending)))
                (is (= "q" (:queue_id identity)))
                (is (nil? (attempt call {:message "exact" :resend (dissoc identity :request_id)})))
                (is (= (if (= boundary "agent/run/start") 1 0) (count (of-type "agent/run/start"))))
                (is (empty? (of-type "message")))
                (when (= boundary "agent/run/start")
                  (is (= "uncertain" (name (get-in (last (of-type "agent/run/end")) [:data :status]))))))
              (finally (kernel/dispose-all! ctx)))))
        (finally (fs/delete-tree dir))))))

(deftest invalid-sources-never-start
  (doseq [trusted [true false]]
    (let [dir (fs/create-temp-dir) path (str (fs/path dir "s.jsonl"))
          ctx (boot path trusted) call (rpc ctx) store (kernel/service ctx :session/store)
          good (seed store "good" :follow-up "exact" "queue/discarded")]
      (try
        (doseq [request (if trusted
                          [(assoc good :message "edited")
                           (assoc good :options {:continuation-of "unsafe"})
                           (assoc-in good [:resend :confirmed] false)
                           (assoc-in good [:resend :session_id] "other")
                           (assoc-in good [:resend :generation] "older")
                           (seed store "steer" :steer "exact" "queue/discarded")
                           (seed store "pending" :follow-up "exact" nil)
                           (seed store "sent" :follow-up "exact" "queue/consumed")
                           (seed store "file" :follow-up [{:type "attachment" :id "missing1" :name "gone"
                                                           :mime "text/plain" :size 1 :workspaceId "1234567890abcdef"}]
                                 "queue/discarded")]
                          [good])]
          (is (nil? (attempt call request))))
        (call "session.clear" {})
        (seed store "good" :follow-up "exact" "queue/discarded")
        (is (nil? (attempt call good)))
        (is (empty? (filter #(= "agent/run/start" (:type %)) ((:events store)))))
        (finally (kernel/dispose-all! ctx) (fs/delete-tree dir))))))

(deftest stale-terminal-and-damaged-log-block-admission
  (let [dir (fs/create-temp-dir) path (str (fs/path dir "s.jsonl"))
        ctx (boot path true) store (kernel/service ctx :session/store)
        request (seed store "late" :follow-up "exact" nil)
        valid (seed store "valid" :follow-up "exact" "queue/discarded")]
    (try
      (try
        ((:append! store) "agent/run/end" {:run-id "interrupted" :status "uncertain"})
        ((:append! store) "queue/discarded" {:id "late" :kind :follow-up :message "exact"})
        (is (nil? (attempt (rpc ctx) request)))
        (finally (kernel/dispose-all! ctx)))
      (spit path "{\"type\":\"queue/resend-pending\"" :append true)
      (let [reopened (boot path true)]
        (try
          (is (nil? (attempt (rpc reopened) valid)))
          (is (empty? (filter #(= "agent/run/start" (:type %)) (:events ((rpc reopened) "session.snapshot" {})))))
          (finally (kernel/dispose-all! reopened))))
      (finally (fs/delete-tree dir)))))

(deftest busy-run-cannot-accept-a-different-resend
  (let [dir (fs/create-temp-dir) path (str (fs/path dir "s.jsonl"))
        entered (promise) done (promise)
        ctx (plugin/boot! {:plugins [{:ns 'qi.plugins.session :config {:path path}}
                                     {:ns 'qi.plugins.trust :config {:trusted true}}
                                     {:ns 'qi.plugins.mock
                                      :config {:generate (fn [_] (deliver entered true) (deref done 5000 nil)
                                                           {:message {:role "assistant" :content "done"} :finish-reason "stop"})}}
                                     {:ns 'qi.plugins.runtime}
                                     {:ns 'qi.plugins.remote-registry}
                                     {:ns 'qi.plugins.remote-api}]})
        store (kernel/service ctx :session/store)
        request (seed store "q" :follow-up "exact" "queue/discarded")
        task (future ((kernel/service ctx :agent/run) "normal"))]
    (try
      (is (true? (deref entered 2000 false)))
      (is (nil? (attempt (rpc ctx) request)))
      (is (not-any? #(get-in % [:data :resend]) ((:events store))))
      (finally (deliver done true) @task (kernel/dispose-all! ctx) (fs/delete-tree dir)))))

(deftest clear-receipt-identifies-the-fence-even-when-a-listener-appends
  (let [dir (fs/create-temp-dir) ctx (boot (str (fs/path dir "s.jsonl")) true)
        store (kernel/service ctx :session/store) call (rpc ctx)
        old (seed store "q" :follow-up "exact" "queue/discarded")
        unsubscribe ((:subscribe! store)
                     #(when (= "session/clear" (:type %))
                        ((:append! store) "session/name" {:name "after"})))]
    (try
      (let [clear (:event (call "session.clear" {}))
            request (seed store "q" :follow-up "exact" "queue/discarded")
            page (call "session.snapshot" {:limit 2})]
        (is (= "session/clear" (:type clear)))
        (is (= (:id clear) (get-in page [:history :origin :id])))
        (is (nil? (attempt call old)))
        (is (:accepted (attempt call (assoc-in request [:resend :generation] (:id clear)))))
        (is (= 1 (count (filter #(= "agent/run/start" (:type %)) ((:events store)))))))
      (finally (unsubscribe) (kernel/dispose-all! ctx) (fs/delete-tree dir)))))

(deftest clear-drains-admission-before-advancing-generation
  (let [dir (fs/create-temp-dir) path (str (fs/path dir "clear.jsonl"))
        ctx (boot path true) call (rpc ctx)
        params (seed (kernel/service ctx :session/store) "q" :follow-up "old text" "queue/discarded")
        started (promise) resume (promise) original generation/record-tree-run!]
    (try
      (with-redefs [generation/record-tree-run!
                    (fn [& args]
                      (when (= :started (last args))
                        (deliver started true)
                        (deref resume 5000 nil))
                      (apply original args))]
        (call "turn.submit" params)
        (is (deref started 2000 false))
        (let [clear (future (call "session.clear" {}))]
          (is (= :waiting (deref clear 100 :waiting)))
          (deliver resume true)
          (is (map? (deref clear 3000 nil)))
          (is (nil? (attempt call params)))))
      (finally (deliver resume true) (kernel/dispose-all! ctx)))
    (try
      (dotimes [_ 2]
        (let [ctx (boot path true) call (rpc ctx)]
          (try
            (is (nil? (attempt call params)))
            (is (not-any? #(or (= "old text" (get-in % [:data :message :content]))
                               (= "agent/run/start" (:type %)))
                          (:events (call "session.snapshot" {:limit 200}))))
            (finally (kernel/dispose-all! ctx)))))
      (finally (fs/delete-tree dir)))))

(deftest old-cleared-tool-delivery-is-not-an-active-message
  (let [dir (fs/create-temp-dir) path (str (fs/path dir "late.jsonl"))
        ctx (boot path true) store (kernel/service ctx :session/store) append! (:append! store)
        scope {:session_id (:session-id store) :run-id "r" :step 1}]
    (try
      (append! "agent/run/start" {:run-id "r"})
      (append! "step/start" scope)
      (let [a (append! "message" (assoc scope :message {:role "assistant" :tool_calls
                                                       [{:id "c" :function {:name "probe" :arguments "{}"}}]}))]
        (append! "session/clear" {})
        (append! "message" (assoc scope :assistant-event-id (:id a) :call-id "c"
                                  :message {:role "tool" :tool_call_id "c" :content "late"}))
        (append! "agent/run/end" {:run-id "r" :status :aborted}))
      (finally (kernel/dispose-all! ctx)))
    (try
      (dotimes [_ 2]
        (let [ctx (boot path true)]
          (try (is (empty? ((:messages (kernel/service ctx :session/store)))))
               (finally (kernel/dispose-all! ctx)))))
      (finally (fs/delete-tree dir)))))

(deftest sensitive-tool-names-stay-out-of-durable-change-events
  (let [dir (fs/create-temp-dir) path (str (fs/path dir "changes.jsonl"))
        ctx (boot path true) store (kernel/service ctx :session/store)
        names #{"mcp__local__sk-test-SECRET" "mcp__ghp_SECRET__probe" "safe"}]
    (try
      (doseq [data [(changes/changes 1 nil {:versions {} :tools names})
                    (changes/changes 2 {:versions {} :tools names} {:versions {} :tools #{}})]]
        (is (:truncated data))
        (is (= ["safe"] (concat (:added data) (:removed data))))
        ((:append! store) "context/changes" data))
      (finally (kernel/dispose-all! ctx)))
    (try
      (is (not (re-find #"SECRET" (slurp path))))
      (let [ctx (boot path true)]
        (try
          (doseq [params [{} {:limit 200}]]
            (is (not (re-find #"SECRET" (pr-str ((rpc ctx) "session.snapshot" params))))))
          (finally (kernel/dispose-all! ctx))))
      (finally (fs/delete-tree dir)))))

(deftest paged-resend-audit-is-scoped-and-never-returns-the-old-message
  (let [dir (fs/create-temp-dir) ctx (boot (str (fs/path dir "audit.jsonl")) true)
        call (rpc ctx) store (kernel/service ctx :session/store)
        clear! #(get-in (call "session.clear" {}) [:event :id])
        first-generation (clear!)
        params (assoc-in (seed store "q" :follow-up "previous body" "queue/discarded")
                         [:resend :generation] first-generation)
        lookup #(call "session.snapshot" {:limit 1 :resend_lookup %})
        identity (:resend params)]
    (try
      (let [run (:run-id (call "turn.submit" params))
            next-generation (clear!)
            _ (seed store "q" :follow-up "new body" "queue/discarded")
            page (lookup identity)
            audit (:resend_audit page)]
        (is (= 1 (count (:events page))))
        (is (= next-generation (get-in audit [:retired_by :id])))
        (is (= ["queue/resend-pending" "agent/run/start"] (mapv :type (:records audit))))
        (is (= [run run] (mapv #(get-in % [:data :run-id]) (:records audit))))
        (is (not (re-find #"previous body|new body" (pr-str audit))))
        (is (nil? (:resend_audit (lookup (assoc identity :session_id "foreign")))))
        (is (nil? (:resend_audit (lookup (assoc identity :generation "missing")))))
        (let [active (:resend_audit (lookup (assoc identity :generation next-generation)))]
          (is (empty? (:records active)))
          (is (nil? (:retired_by active))))
        (is (nil? (attempt call params))))
      (finally (kernel/dispose-all! ctx) (fs/delete-tree dir)))))
