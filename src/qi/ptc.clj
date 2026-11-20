(ns qi.ptc
  "One isolated TypeScript program per run_code. The parent owns tools and effects."
  (:require [babashka.fs :as fs]
            [cheshire.core :as json]
            [clojure.java.io :as io]
            [clojure.string :as str]
            [clojure.walk :as walk]
            [qi.cancellation :as cancel]
            [qi.kernel :as kernel]))

(defn- bindings [ctx]
  (remove #(= "run_code" (:name %)) (kernel/tools ctx)))

(defn- ts-type [{:keys [type properties required items enum anyOf oneOf] :as schema}]
  (cond
    (contains? schema :const) (json/generate-string (:const schema))
    (seq (:allOf schema)) (str/join " & " (map #(str "(" (ts-type %) ")") (:allOf schema)))
    (seq enum) (str/join " | " (map json/generate-string enum))
    (seq (or anyOf oneOf)) (str/join " | " (map ts-type (or anyOf oneOf)))
    (vector? type) (str/join " | " (map #(ts-type (assoc schema :type %)) type))
    (= type "integer") "number"
    (= type "array") (str "Array<" (ts-type items) ">")
    (= type "object")
    (if (seq properties)
      (str "{ " (str/join ", " (for [[key value] (sort-by (comp str key) properties)
                                    :let [key (if (keyword? key) (subs (str key) 1) key)]]
                                (str (json/generate-string key)
                                     (when-not (some #{key} (map #(if (keyword? %) (subs (str %) 1) %) required)) "?")
                                     ": " (ts-type value)))) " }")
      "Record<string, unknown>")
    (contains? #{"boolean" "number" "null" "string"} type) type
    :else "unknown"))

(defn sdk [ctx]
  (str "\n\nOnly run_code is directly callable. Write an async TypeScript function body. "
       "Call the bindings below with await tools.name(args). Use Promise.all for independent reads. "
       "Every program starts fresh. Use inspect(...values) to show selected output. "
       "Uncaught tool errors fail the program; catch ToolCallError to handle a failed call. "
       "Completed effects remain. Inspect current state before repeating any interrupted work.\n"
       "declare function inspect(...values: unknown[]): void;\ndeclare const tools: {\n"
       (str/join "\n" (for [{:keys [name description parameters output-schema]} (bindings ctx)]
                          (str "  // " (str/replace description #"\s+" " ") "\n  "
                               (json/generate-string name) "(args: " (ts-type (walk/keywordize-keys parameters))
                               "): Promise<" (ts-type (walk/keywordize-keys output-schema)) ">;")))
       "\n};"))

(defn schemas [ctx]
  (filterv #(= "run_code" (get-in % [:function :name])) (kernel/tool-schemas ctx)))

(defn- start-worker! []
  (let [worker (io/file (io/resource "qi/ptc/worker.cjs"))
        node (or (fs/which "node") (throw (ex-info "PTC requires Node.js on PATH" {})))
        builder (ProcessBuilder. ^java.util.List [(str node) "--max-old-space-size=128" (.getPath worker)])]
    (.directory builder (.getParentFile worker))
    (.clear (.environment builder))
    (.start builder)))

(defn- send! [writer value]
  (.write writer (json/generate-string value))
  (.write writer "\n")
  (.flush writer))

(defn- tool-reply [available [call {:keys [ok error content value images]}]]
  (let [id (:id call)]
    (when (seq images) (swap! available assoc id images))
    (cond-> {:ok ok :content content :value value}
      (not ok) (assoc :error (or error content))
      (seq images) (assoc :images id)
      (and (seq images) (map? value)) (update :value dissoc :images))))

(defn- run! [ctx dispatch! {:keys [code timeoutMs]} parent]
  (let [tools (into {} (map (juxt :name identity)) (bindings ctx))
        timeout-ms (or timeoutMs 120000)
        allowance (quot (* timeout-ms 1024) 60000)
        token (cancel/create-token)
        process (start-worker!)
        kill! (cancel/on-cancel! token #(.destroyForcibly process))
        unlink! (cancel/on-cancel! (:cancel-token parent) #(cancel/cancel! token))
        timer (future (Thread/sleep timeout-ms) (cancel/cancel! token))
        output (StringBuilder.)
        truncated (atom false)
        ;; Keep bitmap bytes in the host. The guest can select attachments
        ;; only from tool results issued to this program.
        available (atom {})
        selected (atom [])
        call-count (atom 0)
        outcome (fn [error]
                  (cond-> {:ok (nil? error) :output (str/replace (str output) #"\n\z" "")
                           :outputTruncated @truncated :calls @call-count}
                    error (assoc :error error)
                    (seq @selected) (assoc :images (vec (mapcat @available @selected)))))]
    (try
      (with-open [reader (io/reader (.getInputStream process) :encoding "UTF-8")
                  writer (io/writer (.getOutputStream process) :encoding "UTF-8")]
        (send! writer {:code code :timeoutMs timeout-ms :names (vec (keys tools)) :allowance allowance})
        (loop []
          (let [line (.readLine reader)]
            (cancel/throw-if-cancelled! token)
            (when-not line (throw (ex-info "PTC worker stopped before returning a result" {})))
            (let [{:keys [type text images calls error] :as frame} (json/parse-string line true)]
              (case type
                "calls"
                (let [attempts (count calls)]
                  (when (or (zero? attempts) (> (swap! call-count + attempts) allowance))
                    (throw (ex-info "PTC subcall allowance exceeded" {})))
                  (send! writer (mapv #(tool-reply available %) (dispatch! tools calls token parent)))
                  (recur))
                "output" (do (.append output ^String text)
                             (when (:truncated frame) (reset! truncated true))
                             (when (seq images)
                               (swap! selected #(vec (distinct (concat % (filter (partial contains? @available) images))))))
                             (recur))
                "done" (do (reset! truncated (boolean (:truncated frame))) (outcome nil))
                "failed" (outcome error)
                (throw (ex-info "Unexpected PTC worker frame" {})))))))
      (catch Exception e
        (cancel/throw-if-cancelled! (:cancel-token parent))
        (if (:terminate (ex-data e))
          (throw e)
          (outcome (if (cancel/cancelled? token) "Program timed out." (ex-message e)))))
      (finally
        (future-cancel timer)
        (.destroyForcibly process)
        (.waitFor process)
        (unlink!)
        (kill!)))))

(defn tool [ctx dispatch!]
  {:name "run_code"
   :description "Run an isolated TypeScript program with the session tool SDK. Use inspect to return selected values."
   :parameters {:type "object" :additionalProperties false :required ["code" "description"]
                :properties {:code {:type "string" :minLength 1 :maxLength 100000}
                             :description {:type "string" :pattern "\\S" :maxLength 1000}
                             :timeoutMs {:type "integer" :minimum 1 :maximum 600000}}}
   :execution-mode :sequential :uncertain-on-cancel true
   :execute (partial run! ctx dispatch!)
   :result-error? (fn [_ result] (not (:ok result)))
   :result-details (fn [_ result] (select-keys result [:calls :outputTruncated]))
   :result-images (fn [_ result] (:images result))
   :render (fn [_ {:keys [output error outputTruncated]}]
             (str/join "\n" (remove #(or (nil? %) (= "" %))
                                    [output (when error (str "ERROR: " error))
                                     (when outputTruncated "[Output truncated. Inspect current state before repeating any actions.]")])))})
