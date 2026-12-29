(ns qi.plugins.session-catalog
  "Discover and index append-only session logs without opening them for writes."
  (:require [qi.kernel :as kernel]
            [cheshire.core :as json]
            [clojure.java.io :as io]
            [clojure.string :as str])
  (:import [java.nio ByteBuffer]
           [java.nio.file FileSystems FileVisitOption Files LinkOption Path]))

(def ^:private no-follow (into-array LinkOption [LinkOption/NOFOLLOW_LINKS]))

(defn- parse-line [line]
  (when-not (str/blank? line)
    (try (json/parse-string line true)
         (catch Exception _ nil))))

(defn- add-event [entry event]
  (let [data (:data event)
        entry (assoc entry :event-count (inc (:event-count entry)) :updated-at (:at event))]
    (case (:type event)
      "session/start" (if-let [id (:session_id data)]
                        (assoc entry :start-id (or (:start-id entry) id))
                        entry)
      "session/fork" (assoc entry :session-id (:session_id data)
                                 :parent-session-id (:parent_session_id data))
      "session/name" (assoc entry :name (or (:name data) (:name entry)))
      "session/label" (assoc entry :label (or (:label data) (:label entry)))
      "message" (update entry :message-count inc)
      entry)))

(defn- snapshot-reader [channel]
  ;; Bound each pass to the open file's length, even if the writer never
  ;; pauses. The enclosing with-open owns the channel.
  (let [end (.size channel)]
    (io/reader
     (proxy [java.io.InputStream] []
       (close [] nil)
       (available [] 0)
       (read [buffer offset length]
         (let [remaining (- end (.position channel))]
           (if (pos? remaining)
             (.read channel (ByteBuffer/wrap buffer offset (min length remaining)))
             -1)))))))

(defn- describe [^Path path]
  (with-open [channel (Files/newByteChannel path no-follow)
              reader (snapshot-reader channel)]
    (let [entry (transduce (keep parse-line) (completing add-event)
                           {:start-id nil :session-id nil :parent-session-id nil
                            :name nil :label nil :event-count 0 :message-count 0
                            :updated-at nil}
                           (line-seq reader))]
      ;; A fork inherits the original start and may contain earlier fork events.
      (-> entry
          (dissoc :start-id)
          (assoc :path (str (.toAbsolutePath path))
                 :session-id (or (:session-id entry) (:start-id entry)))))))

(def ^:private stamp-attributes
  ;; Keep full timestamp precision. Unix ctime also catches in-place rewrites
  ;; that restore mtime, while fileKey distinguishes same-size replacements.
  (if (contains? (.supportedFileAttributeViews (FileSystems/getDefault)) "unix")
    "unix:isRegularFile,fileKey,size,lastModifiedTime,creationTime,ctime"
    "basic:isRegularFile,fileKey,size,lastModifiedTime,creationTime"))

(defn- file-stamp [^Path path]
  (let [attrs (Files/readAttributes path stamp-attributes no-follow)]
    (when (get attrs "isRegularFile") attrs)))

(defn- grew? [before after]
  (and (get before "fileKey")
       (= (get before "fileKey") (get after "fileKey"))
       (> (get after "size") (get before "size"))))

(defn- read-record [path initial]
  ;; Retry only the growing log. If its writer stays ahead of us, the last
  ;; pass is an append-only prefix, never a cache hit for the later stamp.
  (loop [before initial retries 2]
    (let [entry (describe path)
          after (file-stamp path)]
      (cond
        (= before after) {:stamp before :entry entry}
        (not (grew? before after))
        (throw (ex-info "Session log changed during catalog scan"
                        {:path (str path) :retryable true}))
        (pos? retries) (recur after (dec retries))
        :else {:entry (with-meta entry {:unstable true})}))))

(defn- index-file [previous ^Path path]
  (when-let [stamp (file-stamp path)]
    (let [cached (get previous path)]
      (if (and (get stamp "fileKey") (= stamp (:stamp cached)))
        cached
        (read-record path stamp)))))

(defn- linked-parent? [^Path root]
  ;; Files/walk does not check ancestors of its starting point. Keep absolute
  ;; paths under system aliases such as /var and /tmp usable on macOS.
  (loop [parent (.getParent root)]
    (when parent
      (if (Files/isSymbolicLink parent)
        (not (and (= "Mac OS X" (System/getProperty "os.name"))
                  (#{"/var" "/tmp" "/etc"} (str parent))))
        (recur (.getParent parent))))))

(defn- scan-directory [previous index directory]
  (let [root (.toPath (io/file directory))]
    (if (or (linked-parent? root) (Files/notExists root no-follow))
      index
      (with-open [paths (Files/walk root (make-array FileVisitOption 0))]
        (reduce (fn [acc path]
                  (if-let [record (index-file previous path)]
                    (-> acc
                        (assoc-in [:files path] record)
                        (update :entries conj (:entry record)))
                    acc))
                index
                (->> (iterator-seq (.iterator paths))
                     rest
                     (filter #(str/ends-with? (str %) ".jsonl"))))))))

(defn- scan [directories previous]
  (let [index (reduce (partial scan-directory previous) {:files {} :entries []} directories)]
    (assoc index :entries (vec (sort-by :updated-at #(compare %2 %1) (:entries index))))))

(defn- catalog-reader [directories]
  ;; Publish the delay before doing any I/O. Overlapping calls force the same
  ;; scan. A failed delay must never replace the last successful snapshot.
  (let [current (atom nil)
        rescan (fn [previous]
                 (try (scan directories (some-> previous deref :files))
                      (catch Throwable error
                        (reset! current previous)
                        (throw error))))]
    (fn [refresh?]
      (let [result (swap! current
                          (fn [previous]
                            (if (or (nil? previous) (and refresh? (realized? previous)))
                              (delay (rescan previous))
                              previous)))]
        (:entries @result)))))

(def plugin
  {:id :session/catalog
   :description "Session JSONL discovery, metadata index, and parent catalog."
   :provides #{:session/catalog}
   :start
   (fn [ctx {:keys [directory]}]
     (let [directories (if directory
                         [directory]
                         [".qi-agent/sessions" ".bb-agent/sessions"])
           entries (catalog-reader directories)]
       (kernel/register-service!
        ctx :session/catalog
        {:directory (.getAbsolutePath (io/file (first directories)))
         :directories (mapv #(.getAbsolutePath (io/file %)) directories)
         :list #(entries false)
         :refresh! #(entries true)
         :find (fn [session-id]
                 (some #(when (= session-id (:session-id %)) %) (entries false)))}))
     nil)})
