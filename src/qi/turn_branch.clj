(ns qi.turn-branch
  "Select an inclusive, settled transcript prefix without exporting control state."
  (:require [qi.tool-recovery :as recovery]
            [clojure.string :as str]))

(def ^:private transcript
  #{"session/start" "session/clear" "session/fork" "session/compaction"
    "agent/continuation" "agent/run/start" "agent/run/end" "step/start" "step/end" "message"
    "tool/call" "tool/start" "tool/result" "context/prune" "context/changes"
    "context/compaction" "context/budget" "usage/request"})

(defn- relink [events]
  ;; Removing control events must not leave dangling links in session.tree.
  (let [ids (set (map :id events))]
    (mapv (fn [event prior]
            (cond
              (nil? prior) (dissoc event :parent_id)
              (ids (:parent_id event)) event
              :else (cond-> (assoc event :parent_id (:id prior))
                      (get-in event [:data :checkout_event_id])
                      (assoc-in [:data :checkout_event_id] (:id prior)))))
          events (cons nil events))))

(defn- invalid! []
  (throw (ex-info "无法核实已完成的轮次，请刷新会话后重试。"
                  {:code :invalid_fork_boundary :retryable false})))

(defn- run-id [{:keys [data]}]
  (when (and (:run-id data) (:run_id data) (not= (:run-id data) (:run_id data))) (invalid!))
  (or (:run-id data) (:run_id data)))

(defn- ancestry [events floor]
  ;; Legacy linear logs omit parent_id. An explicit parent must be a unique,
  ;; earlier event in this generation. Checkpoints without a checkout retain
  ;; their entire ancestry, including the original pre-summary transcript.
  (let [index (group-by :id events)]
    (loop [n (count events) path #{}]
      (if (<= n floor)
        (do (when-not (= n floor) (invalid!)) path)
        (let [{:keys [id parent_id data type]} (nth events (dec n))
              checkout (when (= type "session/compaction") (:checkout_event_id data))
              parent (if parent_id (:seq (first (index parent_id))) (dec n))]
          (when-not (and (string? id) (not (str/blank? id)) (= 1 (count (index id)))
                         (or (nil? checkout) (= checkout parent_id))
                         (integer? parent) (< parent n)) (invalid!))
          (recur parent (conj path n)))))))

(defn- owned-path [events session-id floor]
  (let [path (ancestry events floor)
        prior (when (pos? floor)
                (some #(when (#{"session/start" "session/fork"} (:type %)) %)
                      (rseq (subvec events 0 floor))))
        initial (when prior (assoc prior :type "session/start"
                                   :data (select-keys (:data prior) [:session_id])))]
    ;; A checkout into inherited history can skip a fork marker. Keep the
    ;; ownership transition, without bringing its abandoned messages along.
    (loop [remaining (seq (subvec events (max 0 (dec floor))))
           owner (get-in initial [:data :session_id]) result (cond-> [] initial (conj initial))]
      (if-let [{:keys [type data seq] :as event} (first remaining)]
        (let [marker? (#{"session/start" "session/fork"} type)
              next-owner (if marker? (:session_id data) owner)
              include? (or marker? (= seq floor) (path seq))]
          (when (and include?
                     (or (not (string? next-owner))
                         (and (= type "session/start") owner)
                         (and (= type "session/fork") (:parent_session_id data)
                              (not= owner (:parent_session_id data)))
                         (and (transcript type) (contains? data :session_id)
                              (not= next-owner (:session_id data)))))
            (invalid!))
          (recur (next remaining) next-owner (cond-> result include? (conj event))))
        (do (when-not (= owner session-id) (invalid!)) result)))))

(defn- generation [events]
  (or (some #(when (= "session/clear" (:type %)) (:seq %)) (rseq events)) 0))

(defn tail [events session-id]
  (if (some #(get-in % [:data :checkout_event_id]) events)
    (relink (owned-path events session-id (generation events)))
    events))

(defn prefix [events session-id diagnostics {:keys [session_id seq id] :as at}]
  (let [current (generation events)]
    (when-not (and (empty? diagnostics) (= session-id session_id) (= (:generation at) current)
                   (integer? seq) (< current seq) (<= seq (count events))) (invalid!))
    (let [path (owned-path events session-id current)
          selected (vec (take-while #(<= (:seq %) seq) path))
          end (peek selected)
          run (run-id end)
          matching? #(= run (run-id %))
          starts (filter #(and (= "agent/run/start" (:type %)) (matching? %)) path)
          terminals #{"agent/run/end" "agent.run/end"}
          body (->> selected (drop-while #(not= % (first starts))) rest butlast)
          prefix (filterv #(transcript (:type %)) selected)]
      (when-not (and (= seq (:seq end)) (= id (:id end)) (= "agent/run/end" (:type end))
                     (#{:completed "completed"} (get-in end [:data :status]))
                     (string? run) (not (str/blank? run))
                     (= 1 (count starts))
                     (= 1 (count (filter #(and (terminals (:type %)) (matching? %)) path)))
                     (not-any? #(#{"agent/run/start" "agent/run/end" "agent.run/end" "session/fork"
                                   "agent/aborted"} (:type %)) body)
                     (every? #(or (not (transcript (:type %))) (nil? (run-id %)) (matching? %)) body)
                     (some #(and (= "message" (:type %)) (= "assistant" (get-in % [:data :message :role]))) body))
        (invalid!))
      (recovery/complete-messages prefix session-id)
      ;; A boundary inherited from A can precede the A→B transition in B.
      ;; Carry only those validated ownership edges through to the new fork.
      ;; Their original boundaries may point into the discarded suffix.
      (let [edges (for [e (drop (count selected) path)
                        :when (= "session/fork" (:type e))]
                    (-> e (dissoc :parent_id)
                        (update :data select-keys [:session_id :parent_session_id])))]
        (relink (into prefix edges))))))
