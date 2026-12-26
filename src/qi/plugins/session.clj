(ns qi.plugins.session
  "Recoverable append-only JSONL sessions with checkpoints and safe forks."
  (:require [qi.kernel :as kernel]
            [qi.turn-branch :as branch]
            [qi.instruction-changes :as changes]
            [qi.cancellation :as cancellation]
            [qi.context-summary :as summary]
            [qi.secure-files :as secure]
            [qi.provenance :as provenance]
            [cheshire.core :as json]
            [clojure.java.io :as io]
            [clojure.string :as str])
  (:import [java.io FileOutputStream]
           [java.nio.charset StandardCharsets]
           [java.nio.file CopyOption Files StandardCopyOption]
           [java.time Instant]))

(defn- valid-event? [event]
  (and (map? event)
       (or (string? (:type event)) (keyword? (:type event)))
       (map? (:data event))))

(defn- load-events [path]
  (if-not (and path (.isFile (io/file path)))
    {:events [] :diagnostics []}
    (with-open [reader (io/reader path)]
      (reduce
       (fn [{:keys [events diagnostics]} [line-number line]]
         (if (str/blank? line)
           {:events events :diagnostics diagnostics}
           (try
             (let [event (json/parse-string line true)]
               (if (valid-event? event)
                 {:events (conj events event) :diagnostics diagnostics}
                 {:events events
                  :diagnostics
                  (conj diagnostics
                        {:line line-number :reason "Invalid event shape"})}))
             (catch Throwable error
               {:events events
                :diagnostics
                (conj diagnostics
                      {:line line-number
                       :reason (str "Invalid JSON: " (ex-message error))})}))))
       {:events [] :diagnostics []}
       (map-indexed (fn [index line] [(inc index) line])
                    (line-seq reader))))))

(defn- ensure-parent! [path]
  (when-let [parent (.getParentFile (io/file path))]
    (when-not (or (.isDirectory parent) (.mkdirs parent))
      (throw (ex-info "Could not create session directory"
                      {:path (str parent)})))
    (secure/protect-managed-parents! parent)))

(defn- migrate-session-permissions! [path]
  (let [target (io/file path)
        parent (.getParentFile target)]
    (ensure-parent! path)
    (when (and parent (secure/managed-state-root parent))
      (doseq [file (or (.listFiles parent) (make-array java.io.File 0))
              :when (and (.isFile file)
                         (or (str/ends-with? (.getName file) ".jsonl")
                             (str/ends-with? (.getName file) ".writer.lock")))]
        (secure/protect-file! file)))
    (secure/ensure-owner-file! target)))

(defn- ensure-line-boundary! [path]
  (let [target (io/file path)]
    (when (and (.isFile target) (pos? (.length target)))
      (with-open [file (java.io.RandomAccessFile. target "r")]
        (.seek file (dec (.length file)))
        (when-not (= 10 (.read file))
          (with-open [output (FileOutputStream. target true)]
            (.write output (.getBytes "\n" StandardCharsets/UTF_8))
            (.flush output)
            (.force (.getChannel output) true)))))))

(defn- append-json-line! [output item fsync?]
  (when output
    (.write output
            (.getBytes (str (json/generate-string item) "\n")
                       StandardCharsets/UTF_8))
    (.flush output)
    (when fsync? (.force (.getChannel output) true))))

(defn- event [type data parent-id sequence]
  (cond-> {:id (str (random-uuid))
           :seq sequence
           :at (str (Instant/now))
           :type type
           :data data}
    parent-id (assoc :parent_id parent-id)))

(defn- replay-events [events]
  ;; Older writers could deliver a tool message after clear. Retire only a
  ;; proven pre-clear pair, leaving ambiguous orphan messages for recovery.
  (let [by-id (group-by :id (filter #(= "message" (:type %)) events))
        fence (volatile! 0)]
    (mapv
     (fn [{:keys [type data seq] :as event}]
       (case type
         "session/clear" (do (vreset! fence seq) event)
         "context/changes" (update event :data changes/sanitize)
         "message"
         (let [[assistant & duplicates] (get by-id (:assistant-event-id data))
               source (:data assistant)
               call (:call-id data)]
           (if (and (= "tool" (get-in data [:message :role]))
                    assistant (empty? duplicates) (< (:seq assistant) @fence)
                    (= "assistant" (get-in source [:message :role]))
                    (every? #(and (some? (get data %)) (= (get data %) (get source %)))
                            [:session_id :run-id :step])
                    (string? call) (= call (get-in data [:message :tool_call_id]))
                    (= 1 (count (filter #(= call (:id %)) (get-in source [:message :tool_calls])))))
             (assoc event :type "session/retired" :data {:assistant-event-id (:id assistant)})
             event))
         event))
     events)))

(defn- normalize-sequences [events]
  (mapv (fn [index item] (assoc item :seq (inc index)))
        (range)
        events))

(defn- message-event? [item]
  (contains? #{"message" :message} (:type item)))

(defn- effective-messages [events]
  (reduce
   (fn [messages item]
     (cond
       (contains? #{"message" :message} (:type item))
       (conj messages (get-in item [:data :message]))

       (contains? #{"session/clear" :session/clear} (:type item))
       []

       (contains? #{"session/compaction" :session/compaction} (:type item))
       (vec (get-in item [:data :replacement_messages]))

       :else messages))
   [] events))

(defn compaction-plan
  "Split a snapshot without separating an assistant tool batch from its results.
  Retention is a minimum: a boundary inside a batch moves before that batch."
  [messages retain]
  (let [messages (vec messages)
        target (max 0 (- (count messages) retain))
        boundary
        (loop [index 0 pending #{} safe 0]
          (if (= index target)
            safe
            (let [message (nth messages index)
                  pending (cond
                            (seq (:tool_calls message))
                            (into pending (map :id (:tool_calls message)))

                            (= "tool" (:role message))
                            (disj pending (:tool_call_id message))

                            :else pending)
                  next-index (inc index)]
              (recur next-index pending
                     (if (empty? pending) next-index safe)))))]
    {:messages messages
     :dropped (subvec messages 0 boundary)
     :retained (subvec messages boundary)}))

(defn protected-compaction-plan
  "Keep the exact latest user instruction while summarizing complete earlier
  batches, including those in its current turn. Never split a tool batch."
  [messages retain]
  (let [{:keys [messages dropped] :as plan} (compaction-plan messages retain)
        boundary (count dropped)
        user-index (last (keep-indexed #(when (summary/user-instruction? %2) %1) messages))
        protect? (and user-index (< user-index boundary))
        dropped-indexes (vec (remove #(and protect? (= % user-index)) (range boundary)))
        retained-indexes (cond-> [] protect? (conj user-index))
        retained-indexes (into retained-indexes (range boundary (count messages)))]
    (assoc plan :dropped (mapv messages dropped-indexes) :retained (mapv messages retained-indexes)
                :dropped-message-indexes dropped-indexes :retained-message-indexes retained-indexes
                :protected-user-index user-index)))

(defn- context-revision [events]
  (or (some #(when (contains? #{"message" :message "session/clear" :session/clear
                                "session/compaction" :session/compaction} (:type %)) (:seq %))
            (rseq (vec events))) 0))

(defn- write-events-atomically! [destination events]
  (ensure-parent! destination)
  (let [target (.getCanonicalFile (io/file destination))
        parent (or (.getParentFile target) (.getCanonicalFile (io/file ".")))
        temporary (java.io.File/createTempFile ".qi-agent-fork-" ".jsonl"
                                                parent)]
    (try
      (secure/protect-file! temporary)
      (with-open [writer (io/writer temporary)]
        (doseq [item events]
          (.write writer (str (json/generate-string item) "\n")))
        (.flush writer))
      (try
        (Files/move (.toPath temporary) (.toPath target)
                    (into-array CopyOption [StandardCopyOption/ATOMIC_MOVE]))
        (catch Throwable error
          (if (.exists temporary)
            (Files/move (.toPath temporary) (.toPath target)
                        (make-array CopyOption 0))
            (throw error))))
      (finally
        (when (.exists temporary) (.delete temporary))))
    (secure/protect-file! target)
    (str target)))

(def plugin
  {:id :session/append-only
   :description "Recoverable append-only session log with resume/fork/compaction."
   :provides #{:session/store}
   :start
   (fn [ctx {:keys [path retain-messages max-summary-chars fsync? provenance]
             :or {retain-messages 12 max-summary-chars 8000 fsync? true}}]
     (when-not (and (pos-int? retain-messages) (pos-int? max-summary-chars))
       (throw (ex-info "Session compaction limits must be positive integers"
                       {:retain-messages retain-messages
                        :max-summary-chars max-summary-chars})))
     (when path
       (migrate-session-permissions! path)
       (ensure-line-boundary! path))
     (let [{loaded-events :events loaded-diagnostics :diagnostics}
           (load-events path)
           loaded-events (replay-events (normalize-sequences loaded-events))
           events (atom loaded-events)
           diagnostics (atom loaded-diagnostics)
           output (when path (FileOutputStream. (io/file path) true))
           listeners (atom {})
           lock (Object.)
           session-id (or (some #(when (= "session/fork" (:type %))
                                   (get-in % [:data :session_id]))
                                (reverse loaded-events))
                          (some #(when (= "session/start" (:type %))
                                   (get-in % [:data :session_id]))
                                loaded-events)
                          (str (random-uuid)))
           source (provenance/sanitized provenance)
           with-source (fn [data]
                         (if provenance
                           (merge data source {:session_id session-id})
                           data))
           notify! (fn [item]
                     (doseq [listener (vals @listeners)]
                       (try (listener item) (catch Throwable _)))
                     item)
           persist! (fn [item]
                      (when path
                        (try (append-json-line! output item fsync?)
                             (catch Throwable cause
                               ;; A failed force may still have written the line.
                               (swap! diagnostics conj {:reason "Session write outcome uncertain"})
                               (throw cause)))))
           append! (fn
                     ([type data]
                      (locking lock
                        (let [parent-id (:id (last @events))
                              item (event type (with-source data) parent-id
                                          (inc (count @events)))]
                          (persist! item)
                          (swap! events conj item)
                          (notify! item))))
                     ([type data parent-id]
                      (locking lock
                        (let [item (event type (with-source data) parent-id
                                          (inc (count @events)))]
                          (persist! item)
                          (swap! events conj item)
                          (notify! item)))))
           messages #(effective-messages @events)
           snapshot (fn [] (locking lock {:messages (messages) :revision (context-revision @events)}))
           compact-body!
           (fn [{:keys [summary retain plan coverage validate! cancel-token]
                 :or {retain retain-messages}}]
              (when-not (pos-int? retain)
                (throw (ex-info ":retain must be a positive integer"
                                {:retain retain})))
              (locking lock
               (let [current (messages)
                     {:keys [dropped retained] :as plan}
                     (or plan (assoc (protected-compaction-plan current retain)
                                     :snapshot-revision (context-revision @events)))
                     source (when (str/blank? summary) (summary/source dropped))]
                (cond
                  (or (not= current (:messages plan))
                      (and (contains? plan :snapshot-revision)
                           (not= (:snapshot-revision plan) (context-revision @events))))
                  {:compacted false :reason :context-changed
                   :message-count (count current)}

                  (empty? dropped)
                  {:compacted false :message-count (count current)}

                  (and source (> (count source) max-summary-chars))
                  {:compacted false :reason :summary-too-large :message-count (count current)}

                  :else
                  (let [summary-text (or source summary)
                        replacement (summary/replacement summary-text retained)
                        _ (when validate! (validate! replacement))
                        _ (cancellation/throw-if-cancelled! cancel-token)
                        coverage (or coverage (when source
                                                (assoc (summary/coverage dropped source
                                                                         [{:start 0 :end (count source)}])
                                                       :source-message-indexes (:dropped-message-indexes plan)
                                                       :snapshot-revision (:snapshot-revision plan))))
                        item (append!
                              "session/compaction"
                              {:original_message_count (count current)
                               :retained_message_count (count retained)
                               :coverage coverage
                               :replacement_messages replacement})]
                    {:compacted true
                     :event-id (:id item)
                     :message-count (count replacement)})))))
           compact! (fn
                      ([] (compact-body! {}))
                      ([options] (compact-body! options)))
           checkpoint!
           (fn [replacement metadata]
             (when-not (and (vector? replacement) (seq replacement))
               (throw (ex-info "Checkpoint replacement must be a non-empty vector"
                               {:replacement replacement})))
             (let [item (append! "session/compaction"
                                 (merge {:original_message_count
                                         (count (messages))
                                         :retained_message_count
                                         (count replacement)
                                         :replacement_messages replacement}
                                        metadata))]
               {:compacted true
                :event-id (:id item)
                :message-count (count replacement)}))
           fork-body!
           (fn [destination at]
             (when (str/blank? destination)
               (throw (ex-info "Fork destination must not be blank" {})))
             (let [target (.getCanonicalFile (io/file destination))
                   source (some-> path io/file .getCanonicalFile)]
               (when (and source (= source target))
                 (throw (ex-info "Fork destination must differ from source"
                                 {:path (str target)})))
               (when (.exists target)
                 (throw (ex-info "Refusing to overwrite fork destination"
                                 {:path (str target)})))
               (let [selected (if at
                                (normalize-sequences (branch/prefix @events session-id @diagnostics at))
                                (normalize-sequences (branch/tail @events session-id)))
                     fork-session-id (str (random-uuid))
                     fork-event
                     (event "session/fork"
                            (cond-> {:session_id fork-session-id
                                     :parent_session_id session-id
                                     :parent_path (some-> source str)}
                              at (assoc :parent_boundary at))
                            (:id (last selected))
                            (inc (count selected)))]
                 {:path (write-events-atomically!
                         target (conj selected fork-event))
                  :session-id fork-session-id
                  :event-count (inc (count selected))})))
           fork! (fn
                   ([destination] (locking lock (fork-body! destination nil)))
                   ([destination at] (locking lock (fork-body! destination at))))
           label-value (fn []
                         (some #(when (= "session/label" (:type %))
                                  (get-in % [:data :label]))
                               (reverse @events)))
           name-value (fn []
                        (some #(when (= "session/name" (:type %))
                                 (get-in % [:data :name]))
                              (reverse @events)))
           tree (fn []
                  (loop [remaining @events previous nil result []]
                    (if-let [item (first remaining)]
                      (recur (next remaining) (:id item)
                             (conj result
                                   {:id (:id item)
                                    :parent-id (or (:parent_id item) previous)
                                    :type (:type item)
                                    :at (:at item)
                                    :role (get-in item [:data :message :role])}))
                      result)))
           checkout-body!
           (fn [event-id {:keys [summary]}]
              (let [index (first (keep-indexed
                                  #(when (= event-id (:id %2)) %1)
                                  @events))]
                (when-not (and index (= 1 (count (filter #(= event-id (:id %)) @events)))
                               (not-any? #(= "session/clear" (:type %)) (subvec @events (inc index))))
                  (throw (ex-info "Session tree entry was not found"
                                  {:event-id event-id})))
                (let [replayed (effective-messages
                                (subvec (vec @events) 0 (inc index)))
                      replacement (if (str/blank? summary)
                                    replayed
                                    [{:role "system"
                                      :content (str "Branch summary:\n" summary)}])
                      item (append! "session/compaction"
                                    {:original_message_count (count (messages))
                                     :retained_message_count
                                     (count replacement)
                                     :replacement_messages replacement
                                     :checkout_event_id event-id}
                                    event-id)]
                  {:event-id (:id item)
                   :parent-id event-id
                   :message-count (count replacement)})))
           checkout! (fn
                       ([event-id] (locking lock (checkout-body! event-id {})))
                       ([event-id options]
                        (locking lock (checkout-body! event-id options))))
           store {:append! append!
                  :with-log-lock (fn [f] (locking lock (f)))
                  :durable? (boolean (and path fsync?))
                  :events (fn [] (vec @events))
                  :events-after (fn [cursor]
                                  (let [cursor (or cursor 0)]
                                    (->> @events
                                         (filter #(> (:seq %) cursor))
                                         vec)))
                  :subscribe!
                  (fn [listener]
                    (when-not (fn? listener)
                      (throw (ex-info "Session listener must be a function" {})))
                    (let [id (str (random-uuid))]
                      (swap! listeners assoc id listener)
                      (fn [] (swap! listeners dissoc id))))
                  :messages messages
                  :snapshot snapshot
                  :diagnostics (fn [] (vec @diagnostics))
                  :session-id session-id
                  :path (some-> path io/file .getAbsolutePath)
                  :compact! compact!
                  :checkpoint! checkpoint!
                  :fork! fork!
                  :tree tree
                  :active-leaf (fn [] (:id (last @events)))
                  :label (fn [] (label-value))
                  :name (fn [] (name-value))
                  :label! (fn [label]
                            (append! "session/label" {:label label}))
                  :name! (fn [name]
                           (append! "session/name" {:name name}))
                  :checkout! checkout!
                  :clear! (fn []
                            (if-let [clear! (:clear! (kernel/service ctx :agent/session))]
                              (clear!)
                              (append! "session/clear" {})))}]
       (when-not (some #(= "session/start" (:type %)) loaded-events)
         (append! "session/start" (merge source {:session_id session-id})))
       (when provenance
         (append! "session/source" (merge source {:session_id session-id})))
       (kernel/register-service! ctx :session/store store)
       (fn []
         (when output
           (try (.flush output) (catch Throwable _))
           (try (.force (.getChannel output) true) (catch Throwable _))
           (try (.close output) (catch Throwable _))))))})
