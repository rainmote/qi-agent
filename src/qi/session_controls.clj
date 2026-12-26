(ns qi.session-controls
  "Narrow controller operations on the current worker's own registries."
  (:require [qi.kernel :as kernel]))

(defn- check! [ctx tool arguments write?]
  (when write?
    (let [status (:status (kernel/service ctx :approval/policy))]
      (when-not (and status (#{:allow :ask} (:mode (status))))
        (throw (ex-info "Session is read-only" {})))))
  (when-let [denial (kernel/check-tool-guards! ctx {:tool (kernel/tool ctx tool)
                                                   :execution {:name tool :arguments arguments}})]
    (throw (ex-info "Operation denied by tool policy" denial))))

(defn- managed-job [ctx visible {:keys [manager_id job_id]}]
  (let [manager (kernel/require-service ctx :execution/jobs)]
    (when-not (and (= manager_id (:manager-id manager))
                   (some #(= job_id (:job-id %)) (visible manager)))
      (throw (ex-info "Job is no longer managed in this session" {})))
    manager))

(defn register! [ctx method! object-params visible]
  (let [store (kernel/require-service ctx :session/store)
        id {:type "string" :minLength 1 :maxLength 128}
        target {"job_id" id "manager_id" id}]
    (method! "job.list" "List retained jobs visible in this conversation."
             (object-params {}) {:type "object"}
             (fn [_]
               (if-let [manager (kernel/service ctx :execution/jobs)]
                 {:manager_id (:manager-id manager) :jobs (visible manager)}
                 {:jobs []})))
    (method! "job.output" "Read a bounded tail or continue at a character cursor."
             (object-params (assoc target "offset" {:type "integer" :minimum 0}) "job_id" "manager_id")
             {:type "object"}
             (fn [{:keys [job_id offset] :as params}]
               (check! ctx "job_output" params false)
               (let [manager (managed-job ctx visible params)
                     limit (min 8192 (get-in manager [:limits :max-read-chars]))
                     job (some #(when (= job_id (:job-id %)) %) ((:list manager)))
                     start (or offset (max 0 (- (:output-chars job) limit)))]
                 (select-keys ((:output manager) {:job-id job_id :offset start :limit limit} {})
                              [:status :output :offset :next-offset :end-offset :available-offset :discarded-chars :truncated]))))
    (method! "job.stop" "Cancel one confirmed, retained job."
             (object-params (assoc target "confirmed" {:type "boolean"}) "job_id" "manager_id" "confirmed")
             {:type "object"}
             (fn [{:keys [job_id confirmed] :as params}]
               (when-not (true? confirmed) (throw (ex-info "Confirmation required" {})))
               (check! ctx "job_kill" {:job_id job_id} true)
               (let [manager (managed-job ctx visible params)
                     event ((:append! store) "job/stop-requested" {:job-id job_id :session-id (:session-id store)})]
                 (kernel/emit! ctx :session/event event)
                 (select-keys ((:kill! manager) job_id) [:job-id :status]))))
    (method! "subagent.followup" "Continue a retained direct child by ID and observed run."
             (object-params {"to" id "message_id" id "run_id" id
                             "message" {:type "string" :minLength 1 :maxLength 8000}}
                            "to" "message_id" "run_id" "message")
             {:type "object"}
             (fn [{:keys [to message] :as params}]
               (check! ctx "send_agent" {:id to :message message} true)
               ((:followup! (kernel/require-service ctx :subagents/runtime)) params)))))
