(ns qi.context-prune
  "Pressure-only model views. Checkpoints and summary inputs always use originals."
  (:require [qi.tool-recovery :as recovery]
            [qi.context-summary :as summary]
            [qi.kernel :as kernel]))

(defn- scope [event]
  (select-keys (:data event) (conj recovery/scope-keys :call-id)))

(defn- candidate [{:keys [results by-id]} index {:keys [message event]}]
  (let [text (:content message)
        key (scope event)
        [result & others] (get results key)
        data (:data result)]
    (when (and (= "tool" (:role message)) (string? text) (> (count text) 4096)
               (not (:is-error message)) (empty? (:images message))
               (every? some? (map key (conj recovery/scope-keys :call-id)))
               (= (:tool_call_id message) (:call-id key))
               (every? #(and (string? %) (seq %) (= 1 (count (get by-id %))))
                       [(:id event) (:id result) (:assistant-event-id key)])
               (empty? others)
               (< (:seq (first (by-id (:assistant-event-id key)))) (:seq result) (:seq event))
               (#{:success "success"} (:status data)) (true? (:ok data))
               (not-any? data [:error :is-error :cancelled]) (empty? (:images data))
               (= text (:content data)))
      ;; Keep 768 code points on each side, record half-open UTF-16 offsets.
      (let [start (.offsetByCodePoints text 0 768)
            end (.offsetByCodePoints text (count text) -768)]
        {:index index
         :range {:result-id (:id result) :message-id (:id event)
                 :start start :end end :sha256 (summary/sha256 text)}
         :content (str (subs text 0 start) "\n[… " (- end start)
                       " UTF-16 units omitted from tool result " (:id result) " …]\n"
                       (subs text end))}))))

(defn- fitting-view [request candidates fits?]
  ;; Oldest first. Binary search avoids remeasuring every prefix in long logs.
  (let [view (fn [n]
               (reduce (fn [r {:keys [index content]}]
                         (assoc-in r [:messages index :content] content))
                       request (take n candidates)))]
    (when (and (seq candidates) (fits? (view (count candidates))))
      (loop [low 1 high (count candidates)]
        (if (= low high)
          [(view low) (mapv :range (take low candidates))]
          (let [mid (quot (+ low high) 2)]
            (if (fits? (view mid)) (recur low mid) (recur (inc mid) high))))))))

(defn- consistent? [audits ranges]
  ;; A previous selection of the same result must resolve to exactly the
  ;; same original and range. Unknown log formats fall back to compaction.
  (let [selected (into {} (map (juxt :result-id identity)) ranges)]
    (every? (fn [audit]
              (and (= 1 (:version audit)) (vector? (:ranges audit))
                   (every? #(= % (get selected (:result-id %) %)) (:ranges audit))))
            audits)))

(defn prepare [ctx store request fits?]
  (when (and (:durable? store) (vector? (:messages request)) (empty? ((:diagnostics store))))
    (let [events ((:events store))
          active (try (recovery/complete-messages events (:session-id store))
                      (catch clojure.lang.ExceptionInfo _ nil))]
      (when (and (seq active) (= (:messages request) (mapv :message active)))
        (let [results (group-by scope (filter #(= "tool/result" (:type %)) events))
              ;; A trailing batch has never been seen by the model. Preserve it
              ;; intact, including every sibling result, until a later message.
              pending (count (take-while #(= "tool" (get-in % [:message :role])) (rseq active)))
              seen (subvec active 0 (- (count active) pending))
              lookup {:results results :by-id (group-by :id events)}
              candidates (vec (keep-indexed (partial candidate lookup) seen))
              audits (keep #(when (= "context/prune" (:type %)) (:data %))
                           (take-while #(not= "session/clear" (:type %)) (rseq events)))]
          (when-let [[view ranges] (fitting-view request candidates fits?)]
            (let [audit {:version 1 :ranges ranges}]
              ((:with-log-lock store)
               (fn []
                 (when (and (= events ((:events store))) (empty? ((:diagnostics store)))
                            (consistent? audits ranges))
                   (when-not (= audit (select-keys (first audits) [:version :ranges]))
                     (kernel/emit! ctx :session/event ((:append! store) "context/prune" audit)))
                   (vary-meta view assoc ::original (:messages request))))))))))))
