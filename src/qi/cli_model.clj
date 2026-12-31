(ns qi.cli-model
  "Model selection and offline credential checks for the standalone CLI."
  (:require [clojure.java.io :as io]
            [clojure.string :as str]
            [qi.env :as env]
            [qi.kernel :as kernel]
            [qi.plugin :as plugin]
            [qi.plugins.chatgpt :as chatgpt]
            [qi.provenance :as provenance]))

(def ^:private model-plugins
  '#{qi.plugins.auth-store qi.plugins.model-registry qi.plugins.provider-settings
     qi.plugins.openai qi.plugins.openai-responses qi.plugins.chatgpt
     qi.plugins.anthropic qi.plugins.mock})

(defn- model-specs [profile]
  (filterv #(model-plugins (:ns %)) (:plugins profile)))

(defn- plugin-config [profile ns]
  (some #(when (= ns (:ns %)) (:config %)) (:plugins profile)))

(defn- bundled-default? [profile]
  ;; A project can also have an agent.edn. Compare the actual model specs
  ;; with the shipped Standard preset so edits to the checkout win too.
  (when-let [root (provenance/source-root)]
    (let [standard (io/file root "presets/standard/agent.edn")]
      (and (= (.getCanonicalFile (io/file "agent.edn"))
              (.getCanonicalFile (io/file root "agent.edn")))
           (.isFile standard)
           (= (model-specs profile) (model-specs (plugin/read-config standard)))))))

(defn selection [profile {:keys [config provider mode list fork compact session-info]}]
  (let [default (:default-provider (plugin-config profile 'qi.plugins.model-registry))]
    (cond
      provider {:provider provider :source :flag}
      (or (= mode :rpc) list fork compact session-info) nil
      (and (nil? config) (= :chatgpt default)
           (nil? (:path (plugin-config profile 'qi.plugins.session)))
           (str/blank? (env/get "QI_AGENT_PROVIDER_SETTINGS_FILE" "DAO_PROVIDER_SETTINGS_FILE"))
           (bundled-default? profile))
      (let [fresh? (chatgpt/auth-cache-absent? (plugin-config profile 'qi.plugins.chatgpt))]
        (if (and fresh? (not (str/blank? (env/get "DEEPSEEK_API_KEY")))
                 (str/blank? (env/get "OPENAI_API_KEY")))
          {:provider :deepseek :source :DEEPSEEK_API_KEY :bundled true}
          {:default default :source :profile :bundled true :setup fresh?}))
      :else {:default default :source :profile})))

(defn select! [ctx {:keys [provider default]}]
  (let [registry (kernel/service ctx :llm/registry)
        requested (or provider default)]
    ;; A catalog reload can recover a removed selection by choosing its first
    ;; entry. An explicit CLI/profile choice must resolve before dispatch.
    (when (and requested (not (and registry ((:lookup registry) requested))))
      (throw (ex-info "Provider is not registered. Check :default-provider or use --provider with an ID from `bb qi-agent doctor`."
                      {:code :unknown-provider :available (when registry (mapv :id ((:providers registry))))})))
    (when registry
      (let [current ((:current registry))]
        (if (or provider (and default (not= default (:id current))
                              (not= default (:settings-provider-id current))))
          ((:select! registry) requested)
          current)))))

(defn previous-request [store run-id]
  (->> (reverse ((:events store)))
       (take-while #(not= "session/clear" (:type %)))
       (some (fn [{:keys [type data]}]
               (when (and (= "usage/request" type) (= "main" (some-> (:purpose data) name))
                          (or (nil? run-id) (= run-id (:run-id data))))
                 data)))))

(defn check-history! [store entry {:keys [bundled]} {:keys [continue provider session]}]
  ;; Never route existing history by guessing from the current environment.
  ;; The runtime separately checks the latest terminal under its admission lock.
  (when (or continue (and bundled session))
    (let [previous (previous-request store continue)]
      (when (or (seq ((:diagnostics store)))
                (and (not previous) (or continue (seq ((:messages store))))))
        (throw (ex-info "Cannot confirm the previous request. Inspect the session before retrying." {})))
      (when (and previous (not provider)
                 (not= [(some-> (:provider previous) name) (:model previous)]
                       [(some-> (:id entry) name) (:model entry)]))
        (throw (ex-info "The selected model changed. Check with doctor and confirm the choice with --provider." {}))))))

(def ^:private setup-hint
  "Run `codex login`, or set DEEPSEEK_API_KEY and use --provider deepseek, or set OPENAI_API_KEY and use --provider openai. Check locally with `bb qi-agent doctor`.")

(defn announce! [{:keys [setup source]} entry]
  (binding [*out* *err*]
    (cond
      setup (println setup-hint)
      (= :DEEPSEEK_API_KEY source)
      (println (str "Using deepseek / " (:model entry) " from DEEPSEEK_API_KEY. Override with --provider.")))))

(defn- credential-check [ctx profile {:keys [id settings-provider-id provider]}]
  (if (= :mock provider)
    {:credentials :not-required}
    (let [adapter (case provider
                    :chatgpt-subscription 'qi.plugins.chatgpt
                    :openai-compatible 'qi.plugins.openai
                    :openai 'qi.plugins.openai-responses
                    :anthropic-messages 'qi.plugins.anthropic)
          config (plugin-config profile adapter)
          auth (kernel/require-service ctx :auth/store)
          chat? (= :chatgpt-subscription provider)
          auth-id (if chat?
                    (or (:auth-id config) (:provider-id config) :chatgpt)
                    (or settings-provider-id (:auth-id config) id))
          metadata (some #(when (= auth-id (:id %)) %) ((:providers auth)))
          variable (when (= :environment (:source metadata))
                     (if settings-provider-id (:api-key-env metadata)
                         (or (:api-key-env config) (when (= :openai provider) "OPENAI_API_KEY"))))
          present? (try (let [value ((:resolve! auth) auth-id)]
                          (not (str/blank? (if chat? (:access-token value) (:api-key value)))))
                        (catch Throwable _ false))]
      (cond-> {:credentials (if present? :present :missing) :credential-source (:source metadata)}
        variable (assoc :environment variable)
        (not present?) (assoc :next (cond chat? "Check the Codex login cache and run `codex login`."
                                          variable (str "Set " variable " and retry.")
                                          :else "Check the saved API key for this provider and retry."))))))

(defn doctor [profile choice]
  ;; Do not start a session, external plugins, MCP, or a generation loop.
  (let [specs (model-specs profile)
        has? (set (map :ns specs))
        plugins (into (cond-> []
                        (not (has? 'qi.plugins.auth-store)) (conj {:ns 'qi.plugins.auth-store})
                        (not (has? 'qi.plugins.model-registry)) (conj {:ns 'qi.plugins.model-registry})) specs)
        ctx (plugin/boot! {:plugins plugins} {:allow-external-plugins false})]
    (try
      (let [registry (kernel/require-service ctx :llm/registry)
            providers (mapv #(select-keys % [:id :settings-provider-id :model]) ((:providers registry)))
            direct? (not (has? 'qi.plugins.model-registry))
            entry (when-not (and direct? (or (:provider choice) (not= 1 (count providers))))
                    (try (select! ctx choice)
                         (catch clojure.lang.ExceptionInfo e
                           (when-not (= :unknown-provider (:code (ex-data e))) (throw e)))))
            check (when entry (credential-check ctx profile entry))]
        (merge {:type "doctor" :network :not-checked :selection (:source choice)
                :providers providers :provider (or (:settings-provider-id entry) (:id entry))
                :model (:model entry) :local-ready (boolean (and entry (not= :missing (:credentials check))))}
               check
               {:next (cond
                        (and direct? (not entry)) "Use a single model adapter or add a model registry for --provider."
                        (not entry) "Check --config and :default-provider. Select a registered ID with --provider."
                        (:setup choice) setup-hint
                        (:next check) (:next check)
                        :else "Keep the same --config and --provider options. Replace doctor with --once \"6 * 7?\" to send a task.")}))
      (finally (kernel/dispose-all! ctx)))))
