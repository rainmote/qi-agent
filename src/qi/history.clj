(ns qi.history
  "Read-only display boundary. Recovery always runs on the original log.")

(def limit-schema {:type "integer" :minimum 1 :maximum 200})

(defn- fact [event data]
  (assoc data :event_id (:id event) :seq (:seq event) :at (:at event)))

(defn- evidence [{:keys [data] :as event} fields]
  ;; Only identity and status cross the page boundary. The original arguments,
  ;; output and tool messages are read by sequence when the user opens evidence.
  (assoc (select-keys event [:id :seq :at :type])
         :data (merge (select-keys data [:run-id :session_id :step :assistant-event-id :call-id :name])
                      fields)))

(defn- receipt [event]
  (let [{:keys [details recovery content] :as data} (:data event)]
    (evidence event
              (cond-> (assoc (select-keys data [:ok :is-error :status :uncertain :cancelled])
                             :has-content (some? content)
                             :details (select-keys details [:execution-state :uncertain :recovered :exit-code]))
                recovery (assoc :recovery (select-keys recovery [:execution-state]))))))

(defn- boundary [state {:keys [data type] :as event}]
  (let [{:keys [run-id step call-id id message]} data
        run (or run-id (:active state))
        step (or step (get-in state [:runs run :step]))
        cid (or call-id (:tool_call_id message))
        key [run step cid]
        call (merge {:run-id run :step step :call-id cid}
                    (select-keys data [:session_id :assistant-event-id :name]))]
    (case type
      "agent/run/start" (-> state (assoc :active run)
                            (assoc-in [:runs run] (fact event (select-keys data [:run-id :root-run-id]))))
      "agent/run/end"
      (cond-> (-> state (update :runs dissoc run)
                  (update :calls #(into {} (remove (fn [[k _]] (= run (first k))) %)))
                  (update :queues #(into {} (remove (fn [[_ q]] (= run (:run-id q))) %))))
        (= run (:active state)) (dissoc :active))
      "job/started" (assoc-in state [:jobs (:job-id data)]
                              (fact event (merge {:run-id run :step step}
                                                 (select-keys data [:job-id :source-call-id :status :description :session-id :session_id]))))
      "job/completed" (update state :jobs dissoc (:job-id data))
      "subagent/run/start" (assoc-in state [:jobs [id run-id]]
                                     (fact event (select-keys data [:id :run-id :execution-run-id :status])))
      "subagent/run/end" (update state :jobs dissoc [id run-id])
      "step/start" (cond-> (update-in state [:totals :steps] inc)
                     run (assoc-in [:runs run :step] step))
      "step/end" (cond-> (update state :calls #(into {} (remove (fn [[[r s] _]] (and (= r run) (= s step))) %)))
                   (get-in state [:runs run]) (update-in [:runs run] dissoc :step))
      "queue/added" (assoc-in state [:queues id] (fact event {:id id :kind (:kind data) :run-id run :state "pending"}))
      "queue/consumed" (update state :queues dissoc id)
      "queue/discarded" (assoc-in state [:queues id] (fact event {:id id :kind (:kind data) :run-id run :state "discarded"}))
      "tool/call" (-> state (update-in [:totals :calls] inc)
                      (update-in [:calls key]
                                 #(merge (select-keys % [:declaration :result :receipt :start])
                                         (fact event call) {:invocation (evidence event {})})))
      "tool/start" (update-in state [:calls key]
                              #(assoc (or % (fact event call)) :started true :start (evidence event {})))
      "tool/result"
      (let [ms (or (:duration-ms data) (:duration_ms data))
            state (cond-> state (number? ms) (update-in [:totals :durationMs] + ms))]
        ;; An unscoped legacy result has no open step to carry to the next page.
        (if (or (nil? run) (nil? step))
          (update state :calls dissoc key)
          (update-in state [:calls key]
                     #(assoc (or % (fact event call))
                             :receipt (receipt event) :duplicate-result (boolean (:result %))
                             :result
                             (fact event (merge (select-keys data [:status :ok :is-error :duration-ms])
                                                (select-keys (:recovery data) [:execution-state])))))))
      "message"
      (cond
        (= "user" (:role message)) (update-in state [:totals :turns] inc)
        (seq (:tool_calls message))
        (reduce (fn [s {:keys [id function]}]
                  (assoc-in s [:calls [run step id]]
                            (fact event (assoc call :call-id id :name (:name function)
                                               :assistant-event-id (:id event) :proposed true
                                               :declaration (evidence event
                                                                      {:message {:role (:role message)
                                                                                 :tool_calls [{:id id :function (select-keys function [:name])}]}})))))
                state (:tool_calls message))
        (and (= "tool" (:role message)) (get-in state [:calls key]))
        (assoc-in state [:calls key :delivery]
                  (fact event (assoc (select-keys (:recovery data) [:version :source-result-event-id])
                                     :record (evidence event {:message (select-keys message [:role :tool_call_id])}))))
        :else state)
      state)))

(defn page [events {:keys [generation before limit after]}]
  ;; Store normalizes to contiguous one-based seq at load, including legacy logs.
  (let [current (or (some #(when (= "session/clear" (:type %)) (:seq %)) (rseq events)) 0)
        origin (some #(when (#{"session/clear" "session/fork"} (:type %))
                       (select-keys % [:id :seq])) (rseq events))
        checkout (some #(when (and (= "session/compaction" (:type %))
                                   (get-in % [:data :checkout_event_id])) (:id %))
                       (rseq (subvec events current)))
        floor (max 0 (dec current))
        end (if before (dec before) (count events))]
    (when (or after (and before (nil? generation)) (and generation (not= current generation))
              (not (<= floor end (count events))))
      (throw (ex-info "Stale or invalid history cursor" {:code :history_cursor_invalid})))
    (let [start (max floor (- end (or limit 200)))
          prefix (reduce boundary {:totals {:turns 0 :steps 0 :calls 0 :durationMs 0}}
                         (subvec events floor start))
          records #(vec (sort-by :seq (vals (get prefix %))))]
      {:events (subvec events start end)
       :history {:origin origin :checkout checkout :generation current :head (count events) :before (inc start) :more (> start floor)
                 :totals (:totals prefix) :runs (records :runs) :jobs (records :jobs)
                 :queues (records :queues) :calls (records :calls)}})))

(defn compact-state [state events]
  (let [clear (some #(when (= "session/clear" (:type %)) (:seq %)) (rseq events))]
    (reduce (fn [s k]
              (let [result (get s k)]
                (cond
                  (not (map? result)) s
                  (and clear (:run-id result)
                       (some #(= (:run-id result) (get-in % [:data :run-id]))
                             (subvec events 0 (dec clear)))) (dissoc s k)
                  :else (update s k dissoc :messages :content))))
            state [:last-result :last-outcome])))
