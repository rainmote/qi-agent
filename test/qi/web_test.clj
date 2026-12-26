(ns qi.web-test
  (:require [qi.history]
            [qi.kernel :as kernel]
            [qi.plugin :as plugin]
            [clojure.java.io :as io]
            [clojure.test :refer [deftest is testing]]))

(defn- delete-tree! [file]
  (when (.exists ^java.io.File file)
    (doseq [child (reverse (file-seq file))]
      (.delete ^java.io.File child))))

(deftest session-events-have-stable-cursors-and-subscriptions
  (let [directory (.toFile (java.nio.file.Files/createTempDirectory
                            "qi-agent-web-session-"
                            (make-array java.nio.file.attribute.FileAttribute 0)))
        path (str (io/file directory "session.jsonl"))
        ctx (plugin/boot!
             {:plugins [{:ns 'qi.plugins.session :config {:path path}}]})]
    (try
      (let [store (kernel/require-service ctx :session/store)
            observed (atom [])
            dispose ((:subscribe! store) #(swap! observed conj %))
            event ((:append! store) "message"
                   {:message {:role "user" :content "hello"}})]
        (is (= 1 (:seq (first ((:events store))))))
        (is (= 2 (:seq event)))
        (is (= [event] ((:events-after store) 1)))
        (is (= [event] @observed))
        (dispose)
        ((:append! store) "step/start" {:step 1})
        (is (= 1 (count @observed))))
      (finally
        (kernel/dispose-all! ctx)
        (delete-tree! directory)))))

(deftest remote-registry-validates-and-unregisters-methods
  (let [ctx (plugin/boot! {:plugins [{:ns 'qi.plugins.remote-registry}]})]
    (try
      (let [registry (kernel/require-service ctx :remote/registry)
            dispose
            ((:register! registry)
             {:method "demo.echo"
              :description "Echo a value."
              :params-schema {:type "object" :required ["value"]
                              :properties {"value" {:type "string"}}
                              :additionalProperties false}
              :result-schema {:type "object"}
              :handler (fn [{:keys [value]}] {:value value})})]
        (is (= {:value "ok"} ((:invoke! registry) "demo.echo" {:value "ok"})))
        (is (thrown-with-msg? clojure.lang.ExceptionInfo
                              #"Invalid remote method parameters"
                              ((:invoke! registry) "demo.echo" {})))
        (dispose)
        (is (nil? ((:method registry) "demo.echo"))))
      (finally (kernel/dispose-all! ctx)))))

(deftest remote-interactions-resolve-without-consuming-rpc-input
  (let [ctx (plugin/boot!
             {:plugins [{:ns 'qi.plugins.remote-registry}
                        {:ns 'qi.plugins.remote-interaction
                         :config {:timeout-ms 2000}}]})]
    (try
      (let [prompt (kernel/require-service ctx :ui/prompt)
            registry (kernel/require-service ctx :remote/registry)
            result (future
                     ((:select! prompt)
                      {:title "Approve?" :message "target"
                       :items [{:label "Allow" :value :allow}
                               {:label "Deny" :value :deny}]
                       :default :deny}))]
        (loop [attempt 0]
          (when (and (< attempt 50)
                     (empty? ((:invoke! registry) "interaction.list" {})))
            (Thread/sleep 10)
            (recur (inc attempt))))
        (let [request (first ((:invoke! registry) "interaction.list" {}))]
          (is (string? (:id request)))
          (is (= true
                 (:resolved ((:invoke! registry) "interaction.resolve"
                             {:id (:id request) :decision "allow"}))))
          (is (= :allow (deref result 1000 :timeout)))))
      (finally (kernel/dispose-all! ctx)))))

(deftest bounded-history-reconnect-and-clear
  (let [ctx (plugin/boot! {:plugins [{:ns 'qi.plugins.session :config {:ephemeral true :path nil}}
                                     {:ns 'qi.plugins.mock} {:ns 'qi.plugins.runtime}
                                     {:ns 'qi.plugins.remote-registry} {:ns 'qi.plugins.remote-api}]})]
    (try
      (let [rpc (:invoke! (kernel/require-service ctx :remote/registry))
            store (kernel/require-service ctx :session/store)
            append! (:append! store)
            fill! #(dotimes [_ %] (append! "message" {:message {:role "user" :content (apply str (repeat 180 "x"))}}))
            scope {:run-id "run" :step 2 :call-id "c" :assistant-event-id "a" :name "read"}]
        (append! "agent/run/start" {:run-id "run"})
        (append! "step/start" {:step 2})
        (append! "queue/added" {:id "pending" :message "private"})
        (append! "queue/added" {:id "discard" :message "private"})
        (append! "tool/call" (assoc scope :arguments {:path "private"}))
        (fill! (- 9998 (count ((:events store)))))
        (append! "queue/discarded" {:id "discard" :message "gone"})
        (append! "tool/result" (assoc scope :status "unknown" :ok false))
        (let [full (rpc "session.snapshot" {})
              page (try (rpc "session.snapshot" {:limit 200}) (catch Exception _ nil))
              history (:history page)]
          (is (= 10000 (count (:events full))))
          (is (= 200 (count (:events page))))
          (when page
            (println "snapshot bytes" (mapv #(alength (.getBytes (cheshire.core/generate-string %))) [full page]))
            (is (not (.contains (pr-str history) "private")))
            (is (= "run" (:run-id (first (:runs history)))))
            (is (= scope (select-keys (first (:calls history)) (keys scope))))
            (is (= #{"pending" "discard"} (set (map :id (:queues history)))))
            (fill! 20)
            (let [tail (:events (rpc "session.events" {:after 10000}))
                  ids (loop [page page ids (mapv :id tail)]
                        (let [h (:history page) ids (into (mapv :id (:events page)) ids)]
                          (if (:more h)
                            (recur (rpc "session.events" {:before (:before h) :generation (:generation h) :limit 200}) ids)
                            ids)))]
              (is (= 20 (count tail)))
              (is (= (mapv :id ((:events store))) ids)))
            (rpc "session.clear" {})
            (is (thrown? Exception (rpc "session.events" {:generation (:generation history) :before 9801 :limit 200})))
            (is (= ["session/clear"] (map :type (:events (rpc "session.snapshot" {:limit 200})))))
            (is (thrown? Exception (rpc "session.events" {:before 10 :after 1 :limit 5 :generation 0})))
            (is (thrown? Exception (rpc "session.snapshot" {:limit 201}))))))
      (finally (kernel/dispose-all! ctx)))))

(deftest boundary-preserves-evidence-without-tool-output-or-command
  (let [scope {:run-id "r" :step 1 :assistant-event-id "a" :call-id "c"}
        events (mapv (fn [i [type data]] {:seq i :id (str i) :type type :data data})
                     (iterate inc 1)
                     [["agent/run/start" {:run-id "r"}] ["step/start" {:step 1}]
                      ["job/started" {:job-id "j" :source-call-id "c" :command "private"}]
                      ["queue/added" {:id "q" :message "private"}]
                      ["queue/discarded" {:id "q" :message "private"}]
                      ["tool/call" (assoc scope :arguments "private")]
                      ["tool/start" scope]
                      ["tool/result" (assoc scope :status "unknown" :recovery {:execution-state "unknown"} :content "private")]
                      ["message" (assoc scope :message {:role "tool" :content "private" :tool_call_id "c"}
                                        :recovery {:version 1 :source-result-event-id "8"})]
                      ["agent/run/end" {:run-id "r"}] ["job/completed" {:job-id "j"}]
                      ["message" {:message {:role "user" :content "done"}}]])
        at #(-> (qi.history/page events {:before % :generation 0 :limit 1}) :history)
        history (at 11)]
    (is (= "discarded" (get-in history [:queues 0 :state])))
    (is (= "c" (get-in history [:jobs 0 :source-call-id])))
    (is (= scope (select-keys (get-in history [:calls 0]) (keys scope))))
    (is (true? (get-in history [:calls 0 :started])))
    (is (= "unknown" (get-in history [:calls 0 :result :execution-state])))
    (is (= "8" (get-in history [:calls 0 :delivery :source-result-event-id])))
    (is (not (.contains (pr-str history) "private")))
    (is (= ["j"] (mapv :job-id (:jobs (at 12)))))
    (is (every? empty? (map (at 13) [:jobs :calls :queues :runs])))
    (is (= {:last-outcome {:run-id "r"}} (qi.history/compact-state {:last-outcome {:run-id "r" :messages ["private"]}} events)))))

(deftest paging-retains-action-origin-and-safe-job-description
  (let [events [{:seq 1 :id "clear" :type "session/clear"}
                {:seq 2 :id "fork" :type "session/fork"}
                {:seq 3 :id "job" :type "job/started"
                 :data {:job-id "j" :description "Build" :command "private"}}
                {:seq 4 :id "last" :type "step/end"}]
        h (:history (qi.history/page events {:limit 1}))]
    (is (= {:id "fork" :seq 2} (:origin h)))
    (is (= "Build" (get-in h [:jobs 0 :description])))
    (is (not (.contains (pr-str h) "private")))))

(deftest paged-snapshot-does-not-reintroduce-cleared-manager-jobs
  (let [ctx (plugin/boot! {:plugins [{:ns 'qi.plugins.session :config {:ephemeral true :path nil}}
                                     {:ns 'qi.plugins.mock} {:ns 'qi.plugins.runtime}
                                     {:ns 'qi.plugins.remote-registry} {:ns 'qi.plugins.remote-api}]})]
    (try
      (let [rpc (:invoke! (kernel/require-service ctx :remote/registry))
            append! (:append! (kernel/require-service ctx :session/store))
            job {:job-id "old" :status "completed"}]
        (kernel/register-service! (kernel/plugin-context ctx :test/jobs) :execution/jobs
                                  {:list (constantly [job])})
        (append! "job/started" job)
        (is (= [job] (:background_jobs (rpc "session.snapshot" {:limit 1}))))
        (append! "session/clear" {})
        (is (empty? (:background_jobs (rpc "session.snapshot" {:limit 1})))))
      (finally (kernel/dispose-all! ctx)))))

(deftest background-controls-require-current-manager-and-visible-id
  (let [ctx (plugin/boot! {:plugins [{:ns 'qi.plugins.session :config {:ephemeral true :path nil}}
                                     {:ns 'qi.plugins.mock} {:ns 'qi.plugins.runtime}
                                     {:ns 'qi.plugins.remote-registry} {:ns 'qi.plugins.remote-api}]})
        rpc (:invoke! (kernel/service ctx :remote/registry))
        test-ctx (kernel/plugin-context ctx :test/jobs)
        mode (atom :deny) kills (atom [])
        job {:job-id "j" :status :running :command "private" :output-chars 20}
        params {:job_id "j" :manager_id "current"}]
    (try
      (kernel/register-service! test-ctx :approval/policy {:status #(hash-map :mode @mode)})
      (kernel/register-service! test-ctx :execution/jobs
       {:manager-id "current" :list (constantly [job]) :limits {:max-read-chars 4}
        :kill! (fn [id] (swap! kills conj id) (assoc job :status :cancelling))
        :output (fn [{:keys [offset limit]} _]
                  (assoc job :output "tail" :offset offset :next-offset (+ offset limit)))})
      (is (= "current" (try (:manager_id (rpc "job.list" {})) (catch Exception _ nil))))
      (is (= {:output "tail" :status :running :offset 16 :next-offset 20}
             (rpc "job.output" params)))
      (is (thrown? Exception (rpc "job.stop" (assoc params :confirmed true))))
      (reset! mode :allow)
      (doseq [bad [params (assoc params :confirmed false) (assoc params :confirmed true :pid 2)
                   (assoc params :confirmed true :manager_id "old") (assoc params :confirmed true :job_id "foreign")]]
        (is (thrown? Exception (rpc "job.stop" bad))))
      (is (= {:status :cancelling :job-id "j"} (rpc "job.stop" (assoc params :confirmed true))))
      (rpc "session.clear" {})
      (is (thrown? Exception (rpc "job.output" params)))
      (is (thrown? Exception (rpc "job.stop" (assoc params :confirmed true))))
      (is (= ["j"] @kills))
      (finally (kernel/dispose-all! ctx)))))
