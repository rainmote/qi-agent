(ns qi.system-prompt
  "OMP-style stable prompt template and provider-facing prompt assembly."
  (:require [clojure.java.io :as io]
            [clojure.string :as str]))

(def omp-template
  (delay
    (if-let [resource (io/resource "qi/prompts/omp-system.md")]
      (slurp resource)
      (throw (ex-info "Bundled OMP system prompt was not found"
                      {:resource "qi/prompts/omp-system.md"})))))

(defn- present [value]
  (when-not (str/blank? (or value ""))
    (str/trim value)))

(defn- join-blocks [blocks]
  (let [text (->> blocks (keep present) (str/join "\n\n"))]
    (when-not (str/blank? text) text)))

(defn- context-block [contexts]
  (when (seq contexts)
    (str "# Project Context\n\n"
         (str/join
          "\n\n"
          (map #(str "## " (:name %) " (" (name (:scope %)) ")\n\n"
                     (str/trim (:content %)))
               contexts)))))

(defn- skills-block [skills]
  (when (seq skills)
    (let [always-applied (filter :always-apply skills)]
      (str "# Available Skills\n\n"
           "Skills are specialized instructions. If one matches the task, read "
           "`skill://<name>` before proceeding.\n\n"
           (str/join
            "\n"
            (map #(str "- " (:name %) ": " (:description %)
                       " [" (name (:scope %)) "]"
                       (when (seq (:globs %))
                         (str " globs=" (str/join "," (:globs %)))))
                 skills))
           (when (seq always-applied)
             (str "\n\n# Always-Applied Skill Instructions\n\n"
                  (str/join
                   "\n\n"
                   (map #(str "## " (:name %) "\n\n"
                              (str/trim (:body %)))
                        always-applied))))))))

(defn- tools-block [tool-names]
  (when (seq tool-names)
    (str "# Available Tools\n\n"
         "The runtime has provided these tools for this request: "
         (str/join ", " (sort tool-names)) ".")))

(defn- environment-block [{:keys [workspace local-date project-trusted]}]
  (join-blocks
   [(when (or workspace local-date (some? project-trusted))
      (str "# Runtime Environment\n\n"
           (str/join
            "\n"
            (keep identity
                  [(when workspace (str "- Working directory: `" workspace "`"))
                   (when local-date (str "- Local date: " local-date))
                   (when (some? project-trusted)
                     (str "- Project resources trusted: "
                          (if project-trusted "yes" "no")))]))))]))

(defn- response-detail-block [detail]
  (when detail
    (let [instruction (case (keyword detail)
                        :short "Lead with three concise lines: what changed, verification, and the next action. Keep supporting detail brief."
                        :auto "Lead with a concise result and adapt supporting detail to the task's complexity. Expand actionable failures."
                        :detailed "Explain the result, relevant changes, verification evidence, and remaining actions in detail."
                        (throw (ex-info "Invalid response detail" {:response-detail detail})))]
      (str "# Response detail: " (name detail) "\n\n" instruction
           " Always disclose failed, unknown, partial, or missing verification, even in a short response."
           " This preference changes presentation only; it grants no permissions and never certifies a result."))))

(defn sections
  "Assemble a provider-facing prompt.

  A custom prompt (normally SYSTEM.md) replaces only the stable base. Generated
  context is retained. APPEND_SYSTEM is placed directly after a custom prompt,
  or at the end of the normal generated prompt, matching OMP's composition
  semantics. Explicit custom/append values should be resolved before calling."
  [{:keys [base-prompt custom-prompt append-prompt contexts skills tool-names
           workspace local-date project-trusted response-detail]}]
  (let [custom? (some? (present custom-prompt))
        stable (if custom? custom-prompt base-prompt)
        generated [["project" (context-block contexts)]
                   ["skills" (skills-block skills)]
                   ["tools" (tools-block tool-names)]
                   ["environment" (environment-block {:workspace workspace
                                                       :local-date local-date
                                                       :project-trusted project-trusted})]
                   ["detail" (response-detail-block response-detail)]]
        initial [(if custom? "custom" "base") stable]
        append ["append" append-prompt]]
    (if custom?
      (concat [initial append] generated)
      (concat [initial] generated [append]))))

(defn render [parts] (join-blocks (map second parts)))

(defn assemble [options] (render (sections options)))
