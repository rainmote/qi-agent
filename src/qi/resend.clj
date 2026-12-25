(ns qi.resend
  "Single-writer session log is the authority for follow-up admission."
  (:require [qi.kernel :as kernel]
            [clojure.string :as str]))

(def schema
  {:type "object" :additionalProperties false
   :required ["session_id" "generation" "queue_id" "confirmed"]
   :properties {"session_id" {:type "string" :minLength 1}
                "generation" {:type "string" :minLength 1}
                "queue_id" {:type "string" :minLength 1}
                "confirmed" {:const true}}})

(defn- reject! []
  (throw (ex-info "Follow-up unavailable or already claimed. Check session history."
                  {:code :resend-unavailable :retryable false})))

(defn- eligible? [store message {:keys [session_id generation queue_id confirmed]}]
  (let [events ((:events store))
        boundary (last (filter #(contains? #{"session/clear" "session/fork"} (:type %)) events))
        current (if boundary (rest (drop-while #(not= boundary %) events)) events)
        facts (filter #(and (contains? #{"queue/added" "queue/consumed" "queue/discarded"} (:type %))
                            (= queue_id (get-in % [:data :id]))) current)]
    (and (:durable? store) (empty? ((:diagnostics store)))
         (true? confirmed) (= session_id (:session-id store))
         (not (str/blank? queue_id))
         (= generation (if boundary (:id boundary) "initial"))
         (= ["queue/added" "queue/discarded"] (mapv :type facts))
         ;; Late discard evidence cannot upgrade an already uncertain item.
         (not-any? #(and (contains? #{"agent/run/end" "agent.run/end"} (:type %))
                         (< (:seq (first facts)) (:seq %) (:seq (second facts)))) current)
         (every? (fn [{:keys [data]}]
                   (and (= session_id (:session_id data session_id))
                        (= "follow-up" (some-> (:kind data) name))
                        (= message (:message data)))) facts)
         (not-any? #(or (= "session/archive" (:type %))
                        (= queue_id (get-in % [:data :resend :queue_id]))) current))))

(defn admit!
  "Called under runtime admission. Serialize with clear and fsync the
  reservation before start. An orphan reservation is never dispatched again."
  [ctx message identity envelope record!]
  (let [store (kernel/require-service ctx :session/store)
        trust (kernel/service ctx :project/trust)
        interactions (kernel/service ctx :interaction/remote)]
    ((:with-log-lock store)
     (fn []
       (when-not (and (eligible? store message identity)
                      (:trusted? trust) ((:trusted? trust))
                      (not (and interactions (seq ((:pending interactions))))))
         (reject!))
       (let [data (assoc envelope :resend identity)]
         (record! ctx "queue/resend-pending" data)
         (record! ctx "agent/run/start" data))))))

(defn audit
  "A bounded read of one generation. Never return old message bodies or
  interpret historical admission as permission to start another run."
  [events session-id {:keys [session_id generation queue_id]}]
  (let [fence? #(contains? #{"session/clear" "session/fork"} (:type %))
        origin (if (= "initial" generation) 0
                   (some #(when (and (fence? %) (= generation (:id %))) (:seq %)) events))]
    (when (and (= session-id session_id) origin)
      (let [tail (subvec events origin)
            end (first (filter fence? tail))
            claims (->> tail
                        (take-while (complement fence?))
                        (filter #(and (#{"queue/resend-pending" "agent/run/start"} (:type %))
                                      (= queue_id (get-in % [:data :resend :queue_id]))
                                      (= generation (get-in % [:data :resend :generation]))))
                        ;; A third record is sufficient to disprove uniqueness.
                        (take 3)
                        (mapv #(update % :data select-keys [:session_id :run-id :resend])))]
        {:generation generation :records claims
         :retired_by (when end (select-keys end [:id :seq :type]))}))))
