(ns qi.instruction-changes
  "Per-request fingerprints. Never persist prompt text, paths or schemas here."
  (:require [cheshire.core :as json]
            [clojure.set :as set]
            [qi.context-summary :as summary]))

(defn fingerprint [sections tools]
  {:versions (into (sorted-map)
                   (keep (fn [[category text]]
                           (when (seq text) [category (subs (summary/sha256 text) 0 24)])))
                   ;; The prompt may list more tools than request middleware allows.
                   (conj (remove #(= "tools" (first %)) sections)
                         ["tools" (when (seq tools) (json/generate-string tools))]))
   :tools (set (map #(get-in % [:function :name]) tools))})

(defn- safe-names [names]
  (->> names
       (filter #(and (string? %) (re-matches #"[a-zA-Z0-9_.-]{1,64}" %)
                     (not (re-find #"(?i)(?:^|[^a-z0-9])(sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)" %))))
       sort (take 16) vec))

(defn sanitize [data]
  (let [clean (fn [names] (safe-names (if (sequential? names) names [])))
        plus (clean (:added data)) minus (clean (:removed data))]
    (cond-> (assoc data :added plus :removed minus)
      (or (not= plus (:added data)) (not= minus (:removed data))) (assoc :truncated true))))

(defn changes [step previous current]
  (let [versions (:versions current)
        before (:versions previous)
        names (:tools current)
        old (or (:tools previous) #{})
        added (set/difference names old)
        removed (set/difference old names)
        plus (safe-names added)
        minus (safe-names removed)]
    {:step step :versions versions
     :changed (->> (set/union (set (keys versions)) (set (keys before)))
                   (filter #(not= (get versions %) (get before %))) sort vec)
     :added plus :removed minus
     :truncated (or (< (count plus) (count added)) (< (count minus) (count removed)))}))
