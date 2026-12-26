(ns qi.context-branch-test
  (:require [babashka.fs :as fs]
            [clojure.string :as str]
            [clojure.test :refer [deftest is]]
            [qi.kernel :as kernel]
            [qi.plugin :as plugin]
            [qi.turn-branch :as branch]
            [qi.history :as history]))

(defn- boot [path calls]
  (plugin/boot!
   {:plugins [{:ns 'qi.plugins.session :config {:path (str path)}}
              {:ns 'qi.plugins.mock :config {:context-window 4096
                                             :generate (fn [r] (swap! calls conj r)
                                                         {:message {:role "assistant" :content "summary"}
                                                          :finish-reason "stop"})}}
              {:ns 'qi.plugins.context-manager :config {:context-window 4096 :reserve-tokens 512}}
              {:ns 'qi.plugins.runtime}
              {:ns 'qi.plugins.remote-registry} {:ns 'qi.plugins.remote-api}]}))

(defn- batch! [store text]
  (let [put (:append! store)
        scope {:session_id (:session-id store) :run-id "two" :step 1}
        _ (put "step/start" {:step 1})
        a (put "message" (assoc scope :message {:role "assistant" :tool_calls [{:id "read"}]}))
        scope (assoc scope :assistant-event-id (:id a) :call-id "read")
        r (put "tool/result" (assoc scope :status :success :ok true :content text))]
    (put "message" (assoc scope :message {:role "tool" :tool_call_id "read" :content text}))
    (put "step/end" {:step 1 :tool-count 1})
    r))

(def long-output (str "BEGIN" (apply str (repeat 10000 "😀")) "END"))

(deftest pressure-only-view
  (fs/with-temp-dir [dir {}]
    (let [path (fs/path dir "source.jsonl") calls (atom []) ctx (boot path calls)
          store (kernel/require-service ctx :session/store)
          prepare (:prepare! (kernel/require-service ctx :context/manager))
          put (:append! store)
          request #(hash-map :messages ((:messages store)))]
      (try
        (put "agent/run/start" {:run-id "two"})
        (put "message" {:message {:role "user" :content "exact"}})
        (is (= (request) (prepare (request))))
        (let [result (batch! store long-output)
              _ (put "message" {:message {:role "assistant" :content "checked"}})
              _ (put "agent/run/end" {:run-id "two" :status :completed})
              _ (put "message" {:message {:role "user" :content "current"}})
              original (request)]
          (is (thrown? Exception (prepare (assoc original :system-prompt long-output))))
          (is (empty? @calls))
          (let [view (prepare original)
                text (get-in view [:messages 2 :content])
                audit (filter #(= "context/prune" (:type %)) ((:events store)))]
            (is (empty? @calls))
            (is (= original (request)))
            (is (and text (str/starts-with? text "BEGIN") (str/includes? text "omitted") (str/ends-with? text "END")))
            (is (= (:id result) (get-in (first audit) [:data :ranges 0 :result-id])))
            (is (= view (prepare original)))
            (kernel/dispose-all! ctx)
            (let [reopened (boot path calls)]
              (try
                (let [s (kernel/require-service reopened :session/store)
                      p (:prepare! (kernel/require-service reopened :context/manager))]
                  (is (= original {:messages ((:messages s))}))
                  (is (= view (p original)))
                  (is (= audit (filter #(= "context/prune" (:type %)) ((:events s)))))
                  ((:append! s) "message" {:message {:role "assistant" :content long-output}})
                  (p {:messages ((:messages s))})
                  (is (seq @calls))
                  (is (str/includes? (apply str (map #(get-in % [:messages 0 :content]) @calls)) long-output)))
                (finally (kernel/dispose-all! reopened))))))
        (finally (kernel/dispose-all! ctx))))))

(deftest historical-fork
  (fs/with-temp-dir [dir {}]
    (let [path (fs/path dir "source.jsonl") child (fs/path dir "child.jsonl")
          ctx (boot path (atom [])) store (kernel/require-service ctx :session/store)
          put (:append! store) rpc (:invoke! (kernel/require-service ctx :remote/registry))
          fork #(rpc "session.fork" {:destination (str child) :at %})
          turn (fn [id]
                 (put "agent/run/start" {:run-id id})
                 (put "message" {:message {:role "user" :content id}})
                 (when (= id "two")
                   (batch! store "result")
                   (put "queue/added" {:id "old" :message "unsent"}))
                 (put "message" {:message {:role "assistant" :content (str "answer " id)}})
                 (put "agent/run/end" {:run-id id :status :completed}))]
      (try
        (turn "one")
        (let [end (turn "two") messages ((:messages store))
              at {:session_id (:session-id store) :generation 0 :seq (:seq end) :id (:id end)}]
          (turn "three")
          ((:compact! store) {:summary "later" :retain 1})
          (dotimes [_ 201] (put "trace" {}))
          (turn "four")
          (let [events ((:events store)) before (slurp (str path))
                mid (nth events (- (:seq end) 2))]
            (is (some #{end} (:events (history/page events {:generation 0 :before (get-in (history/page events {}) [:history :before])}))))
            (doseq [wrong [(assoc at :session_id "other") (assoc at :seq 1) (assoc at :id "fake")
                           (merge at (select-keys mid [:id :seq]))]]
              (is (thrown? Exception (fork wrong))))
            (is (not (fs/exists? child)))
            (is (map? (fork at)))
            (is (= before (slurp (str path))))
            (when (fs/exists? child)
              (let [other (boot child (atom [])) s (kernel/require-service other :session/store)]
                (try
                  (is (= messages ((:messages s))))
                  (is (= (:id end) (:parent_id (last ((:events s))))))
                  (is (not-any? #(= "queue/added" (:type %)) ((:events s))))
                  ((:append! s) "message" {:message {:role "user" :content "child"}})
                  (is (= before (slurp (str path))))
                  (finally (kernel/dispose-all! other)))))
            (put "session/clear" {})
            (is (thrown? Exception (rpc "session.fork" {:destination (str (fs/path dir "stale")) :at at})))))
        (finally (kernel/dispose-all! ctx))))))

(deftest pruned-overflow-recovers-once-with-original-history
  (fs/with-temp-dir [dir {}]
    (let [requests (atom []) calls (atom 0)
          generate (fn [request]
                     (swap! requests conj request)
                     (if (= :compaction (get-in request [:accounting :purpose]))
                       {:message {:role "assistant" :content "done"} :finish-reason "stop"}
                       (throw (ex-info "context window exceeded" {:context-overflow true}))))
          ctx (plugin/boot!
               {:plugins [{:ns 'qi.plugins.session :config {:path (str (fs/path dir "overflow.jsonl"))}}
                          {:ns 'qi.plugins.mock :config {:generate generate}}
                          {:ns 'qi.plugins.context-manager :config {:context-window 4096 :reserve-tokens 512}}
                          {:ns 'qi.plugins.runtime}]})
          store (kernel/require-service ctx :session/store) put (:append! store)]
      (try
        (kernel/register-tool! (kernel/plugin-context ctx :fixture/overflow)
                               {:name "read" :description "must not replay" :parameters {:type "object"}
                                :execute (fn [_ _] (swap! calls inc))})
        (put "agent/run/start" {:run-id "two"})
        (batch! store long-output)
        (put "message" {:message {:role "assistant" :content "done"}})
        (put "agent/run/end" {:run-id "two" :status :completed})
        (is (thrown-with-msg? Exception #"context window exceeded"
                              ((kernel/require-service ctx :agent/run) "current")))
        (let [main (filter #(= :main (get-in % [:accounting :purpose])) @requests)]
          (is (= 2 (count main)))
          (is (str/includes? (get-in (first main) [:messages 1 :content]) "omitted"))
          (is (= "current" (:content (last (:messages (last main)))))))
        (is (= 1 (count (filter #(= "session/compaction" (:type %)) ((:events store))))))
        (is (zero? @calls))
        (finally (kernel/dispose-all! ctx))))))

(deftest legacy-unscoped-results-stay-verbatim-in-summary
  (fs/with-temp-dir [dir {}]
    (let [calls (atom []) ctx (boot (fs/path dir "old.jsonl") calls)
          store (kernel/require-service ctx :session/store)]
      (try
        (doseq [m [{:role "assistant" :tool_calls [{:id "old"}]}
                   {:role "tool" :tool_call_id "old" :content long-output}
                   {:role "user" :content "current"}]]
          ((:append! store) "message" {:message m}))
        ((:prepare! (kernel/require-service ctx :context/manager)) {:messages ((:messages store))})
        (is (str/includes? (apply str (map #(get-in % [:messages 0 :content]) @calls)) long-output))
        (is (not-any? #(= "context/prune" (:type %)) ((:events store))))
        (finally (kernel/dispose-all! ctx))))))

(deftest cumulative-native-output-trims-only-earlier-success
  (fs/with-temp-dir [dir {}]
    (let [calls (atom []) effects (atom 0)
          text (apply str (repeat 450 "build: compiled ok\n"))
          generate (fn [request]
                     (let [n (count (swap! calls conj request))]
                       (if (<= n 2)
                         {:message {:role "assistant"
                                    :tool_calls [{:id (str "build-" n) :type "function"
                                                  :function {:name "build" :arguments "{}"}}]}
                          :finish-reason "tool_calls"}
                         {:message {:role "assistant" :content "finished"} :finish-reason "stop"})))
          ctx (plugin/boot!
               {:plugins [{:ns 'qi.plugins.session :config {:path (str (fs/path dir "native.jsonl"))}}
                          {:ns 'qi.plugins.model-registry}
                          {:ns 'qi.plugins.mock :config {:generate generate :context-window 4096}}
                          {:ns 'qi.plugins.context-manager :config {:context-window 4096 :reserve-tokens 512}}
                          {:ns 'qi.plugins.runtime}]})
          store (kernel/require-service ctx :session/store)]
      (try
        (kernel/register-tool! (kernel/plugin-context ctx :fixture/build)
                               {:name "build" :description "Offline build log" :parameters {:type "object"}
                                :execute (fn [_ _] (swap! effects inc) text)})
        (is (= "finished" (:content ((kernel/require-service ctx :agent/run) "Run two builds."))))
        (is (= 2 @effects))
        (is (= [:main :main :main] (mapv #(get-in % [:accounting :purpose]) @calls)))
        (let [messages (:messages (last @calls))]
          (is (= ["user" "assistant" "tool" "assistant" "tool"] (mapv :role messages)))
          (is (str/includes? (:content (nth messages 2)) "omitted"))
          (is (= text (:content (last messages)))))
        (is (= [text text] (mapv :content (filter #(= "tool" (:role %)) ((:messages store))))))
        (is (= 1 (count (filter #(= "context/prune" (:type %)) ((:events store))))))
        (finally (kernel/dispose-all! ctx))))))

(deftest fork-after-checkpoint-preserves-only-current-generation
  (fs/with-temp-dir [dir {}]
    (let [ctx (boot (fs/path dir "history.jsonl") (atom []))
          store (kernel/require-service ctx :session/store) put (:append! store)
          child (fs/path dir "after.jsonl")]
      (try
        (put "message" {:message {:role "user" :content "cleared"}})
        (let [clear (put "session/clear" {})]
          (put "agent/run/start" {:run-id "two"})
          (put "message" {:message {:role "user" :content "goal"}})
          (batch! store "tool")
          (put "message" {:message {:role "assistant" :content "done"}})
          ((:compact! store) {:summary "checkpoint" :retain 1})
          (doseq [type ["job/started" "approval/request" "automation/start" "queue/added"]]
            (put type {:id "forbidden"}))
          (let [end (put "agent/run/end" {:run-id "two" :status :completed})
                at {:session_id (:session-id store) :generation (:seq clear) :seq (:seq end) :id (:id end)}
                messages ((:messages store))]
            (is (:context-summary (first messages)))
            ((:fork! store) (str child) at)
            (put "message" {:message {:role "user" :content "parent-only"}})
            (dotimes [_ 2]
              (let [other (boot child (atom [])) s (kernel/require-service other :session/store)]
                (try
                  (is (= messages ((:messages s))))
                  (is (= at (get-in (last ((:events s))) [:data :parent_boundary])))
                  (is (not (re-find #"cleared|forbidden|parent-only" (slurp (str child)))))
                  (finally (kernel/dispose-all! other)))))))
        (finally (kernel/dispose-all! ctx))))))

(deftest incomplete-batch-and-corrected-terminal-cannot-fork
  (fs/with-temp-dir [dir {}]
    (doseq [incomplete? [true false]]
      (let [ctx (boot (fs/path dir (str incomplete? ".jsonl")) (atom []))
            store (kernel/require-service ctx :session/store) put (:append! store)
            path (fs/path dir "rejected.jsonl")]
        (try
          (put "agent/run/start" {:run-id "run"})
          (put "message" {:message (if incomplete? {:role "assistant" :tool_calls [{:id "open"}]}
                                       {:role "assistant" :content "done"})})
          (let [end (put "agent/run/end" {:run-id "run" :status :completed})]
            (when-not incomplete?
              (put "agent/run/end" {:run-id "run" :status :uncertain :host_arbitrated true}))
            (is (thrown? Exception ((:fork! store) (str path)
                                    {:session_id (:session-id store) :generation 0 :id (:id end) :seq (:seq end)})))
            (is (not (fs/exists? path))))
          (finally (kernel/dispose-all! ctx)))))))

(deftest conflicting-prune-receipt-falls-back-to-original-source
  (fs/with-temp-dir [dir {}]
    (let [calls (atom []) ctx (boot (fs/path dir "conflict.jsonl") calls)
          store (kernel/require-service ctx :session/store) put (:append! store)]
      (try
        (put "agent/run/start" {:run-id "two"})
        (let [result (batch! store long-output)]
          (put "message" {:message {:role "assistant" :content "checked"}})
          (put "context/prune" {:version 1 :ranges [{:result-id (:id result) :sha256 "wrong"}]})
          (put "message" {:message {:role "user" :content "current"}})
          ((:prepare! (kernel/require-service ctx :context/manager)) {:messages ((:messages store))})
          (is (str/includes? (apply str (map #(get-in % [:messages 0 :content]) @calls)) long-output))
          (is (= 1 (count (filter #(= "context/prune" (:type %)) ((:events store)))))))
        (finally (kernel/dispose-all! ctx))))))

(deftest checkout-forks-only-live-ancestors
  (fs/with-temp-dir [dir {}]
    (let [ctx (boot (fs/path dir "source.jsonl") (atom []))
          s (kernel/service ctx :session/store) put (:append! s)
          turn (fn [id]
                 (put "agent/run/start" {:run-id id})
                 (put "message" {:message {:role "user" :content id}})
                 (put "message" {:run-id id :message {:role "assistant" :content "done"}})
                 (put "agent/run/end" {:run-id id :status :completed}))
          at #(assoc (select-keys % [:id :seq]) :generation 0 :session_id (:session-id s))
          fork #(apply (:fork! s) (str (fs/path dir %1)) %2)]
      (try
        (let [a (turn "shared") b (turn "abandoned")]
          ((:checkout! s) (:id a))
          ((:compact! s) {:summary "compressed" :retain 1})
          (let [c (turn "current") expected ((:messages s))]
            (is (thrown? Exception (fork "bad" [(at b)])))
            (is (:session-id (fork "ancestor" [(at a)])))
            (doseq [[name args] [["child" [(at c)]] ["tail" []]]]
              (fork name args)
              (let [path (fs/path dir name) copy (boot path (atom []))]
                (try
                  (is (not (str/includes? (slurp (str path)) "abandoned")))
                  (is (str/includes? (slurp (str path)) "shared"))
                  (is (= expected ((:messages (kernel/service copy :session/store)))))
                  (finally (kernel/dispose-all! copy)))))
            ((:clear! s))
            (is (thrown? Exception ((:checkout! s) (:id a))))))
        (finally (kernel/dispose-all! ctx))))))

(deftest fork-requires-unambiguous-ownership
  (let [log (mapv (fn [n [type data]] {:id (str n) :seq n :type type :data data}) (range 1 5)
                  [["session/start" {:session_id "s"}] ["agent/run/start" {:run-id "r"}]
                   ["message" {:run-id "r" :message {:role "assistant" :content "answer"}}]
                   ["agent/run/end" {:run-id "r" :status "completed"}]])
        select #(branch/prefix % "s" [] {:session_id "s" :generation 0 :id "4" :seq 4})]
    (is (= 4 (count (select log))))
    (doseq [bad [(assoc-in log [1 :data :session_id] "other")
                 (assoc-in log [2 :data :run-id] "other")
                 (assoc-in log [3 :data :session_id] "other")
                 (assoc-in log [3 :parent_id] "missing")
                 (assoc-in log [3 :parent_id] "2")
                 (conj log {:id "5" :seq 5 :type "agent.run/end"
                            :data {:run_id "r" :status "uncertain" :host_arbitrated true}})]]
      (is (thrown? Exception (select bad))))))

(deftest inherited-boundary-retains-owner-transitions-across-restarts
  (fs/with-temp-dir [dir {}]
    (let [file #(str (fs/path dir %))
          turn (fn [store run]
                 (let [put (:append! store) scope {:run-id run :session_id (:session-id store)}]
                   (put "agent/run/start" scope)
                   (put "message" (assoc scope :message {:role "assistant" :content run}))
                   (put "agent/run/end" (assoc scope :status :completed))))
          fork (fn [store name end generation]
                 ((:fork! store) (file name)
                  (assoc (select-keys end [:id :seq]) :session_id (:session-id store) :generation generation)))
          reopen (fn [name f]
                   (let [ctx (boot (file name) (atom []))]
                     (try (f (kernel/service ctx :session/store))
                          (finally (kernel/dispose-all! ctx)))))]
      (reopen "a" (fn [s] (turn s "shared") (fork s "b" (turn s "abandoned") 0)))
      (doseq [[from to depth] [["b" "c" 1] ["c" "d" 2] ["d" "e" 3]]]
        (reopen from
                (fn [s]
                  (let [events ((:events s))
                        markers (filter #(#{"session/start" "session/fork"} (:type %)) events)
                        first-end (first (filter #(= "agent/run/end" (:type %)) events))]
                    (is (= depth (dec (count markers))))
                    (is (= (:session-id s) (get-in (last markers) [:data :session_id])))
                    (doseq [[prior marker] (partition 2 1 markers)]
                      (is (= (get-in prior [:data :session_id]) (get-in marker [:data :parent_session_id]))))
                    (when (> depth 1)
                      (is (= ["shared"] (mapv :content ((:messages s)))))
                      (is (not (str/includes? (slurp (file from)) "abandoned"))))
                    (turn s "other")
                    (fork s to first-end 0)))))
      (reopen "e" (fn [s]
                    (let [old (first (filter #(= "agent/run/end" (:type %)) ((:events s))))
                          clear ((:append! s) "session/clear" {})]
                      (is (thrown? Exception (fork s "stale" old 0)))
                      (fork s "fresh" (turn s "fresh") (:seq clear)))))
      (reopen "fresh" (fn [s] (is (= ["fresh"] (mapv :content ((:messages s))))))))))
