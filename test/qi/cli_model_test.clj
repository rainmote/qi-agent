(ns qi.cli-model-test
  (:require [babashka.fs :as fs]
            [babashka.process :as process]
            [cheshire.core :as json]
            [clojure.string :as str]
            [clojure.test :refer [deftest is testing]]
            [org.httpkit.server :as server]))

(defn- run-bb [home env & args]
  (let [child (process/process
               (into [(str (fs/which "bb")) (str "-Duser.home=" home)] args)
               {:env (merge {"PATH" (System/getenv "PATH") "HOME" (str home)
                             "CODEX_HOME" (str (fs/path home ".codex"))
                             "QI_AGENT_HOME" (str (fs/path home ".qi-agent"))
                             "QI_AGENT_SAMPLE_KIND" "fixture"} env)
                :out :string :err :string})
        result (deref child 20000 ::timeout)]
    (when (= ::timeout result)
      (process/destroy-tree child)
      (throw (ex-info "CLI timed out" {})))
    (select-keys result [:exit :out :err])))

(defn- cli [home env & args]
  (apply run-bb home env "qi-agent" args))

(defn- result [process]
  (some-> (:out process) str/split-lines last (json/parse-string true)))

(deftest offline-first-run-selects-only-an-unambiguous-bundled-key
  (let [home (fs/real-path (fs/create-temp-dir)) key-env {"DEEPSEEK_API_KEY" "fixture-only-key"}
        doctor (fn [env & args] (apply cli home env "doctor" "--mode" "json" args))]
    (try
      (let [missing (cli home {} "--once" "hello")]
        (is (= 1 (:exit missing)))
        (is (str/includes? (:err missing) "--provider deepseek"))
        (is (str/includes? (:err missing) "DEEPSEEK_API_KEY")))
      (let [only (doctor key-env)]
        (is (= 0 (:exit only)))
        (is (= ["deepseek" "deepseek-flash" "present" "not-checked"]
               ((juxt :provider :model :credentials :network) (result only))))
        (is (not (str/includes? (str only) "fixture-only-key"))))
      (doseq [[env args provider] [[{} [] "chatgpt"]
                                   [{"DEEPSEEK_API_KEY" "  "} [] "chatgpt"]
                                   [(assoc key-env "OPENAI_API_KEY" "other") [] "chatgpt"]
                                   [key-env ["--provider" "openai"] "openai"]
                                   [key-env ["--config" "agent.edn"] "chatgpt"]]]
        (let [checked (apply doctor env args)]
          (is (= 1 (:exit checked)))
          (is (= [provider false "not-checked"]
                 ((juxt :provider :local-ready :network) (result checked))))))
      (testing "a provider flag cannot select a model in a direct, registry-free profile"
        (is (= 1 (:exit (doctor {} "--config" "examples/mock.edn" "--provider" "mock")))))
      (testing "an existing but broken login must not trigger a provider change"
        (fs/create-dirs (fs/path home ".codex"))
        (spit (str (fs/path home ".codex/auth.json")) "invalid")
        (is (= "chatgpt" (:provider (result (doctor key-env))))))
      (finally (fs/delete-tree home)))))

(deftest isolated-deepseek-first-task-and-explicit-session-recovery
  (let [home (fs/real-path (fs/create-temp-dir))
        ;; Run the shipped entrypoint without ever opening a network socket.
        script (pr-str
                '(do (require '[qi.cli :as cli] '[babashka.http-client :as http] '[cheshire.core :as json])
                     (with-redefs [http/post
                                   (fn [url opts]
                                     (assert (= url "https://api.deepseek.com/chat/completions"))
                                     (assert (= (get-in opts [:headers "authorization"]) "Bearer fixture-only-key"))
                                     (assert (= "deepseek-flash" (:model (json/parse-string (:body opts) true))))
                                     {:status 200 :body (json/generate-string
                                                         {:choices [{:finish_reason "stop" :message {:content "42"}}]})})]
                       (apply cli/entrypoint *command-line-args*)
                       nil)))
        session (str (fs/path home "new.jsonl"))
        args ["--session" session "--mode" "json" "--once" "6 * 7?"]]
    (try
      (let [run (fn [& args]
                  (apply run-bb home {"DEEPSEEK_API_KEY" "fixture-only-key"} "-cp" "src:plugins" "-e" script "--" args))
            fresh (apply run args)]
        (is (= 0 (:exit fresh)))
        (is (= "42" (get-in (result fresh) [:result :content])))
        (is (str/includes? (:err fresh) "DEEPSEEK_API_KEY"))
        (is (not (str/includes? (str fresh (slurp session)) "fixture-only-key")))
        (is (= 0 (:exit (apply run args))))
        (let [other (apply run "--provider" "openai" args)]
          (is (= 1 (:exit other)))
          (is (str/includes? (:err other) "OPENAI_API_KEY")))
        (is (= 1 (:exit (apply run args))) "never send an existing OpenAI turn to DeepSeek implicitly"))
      (finally (fs/delete-tree home)))))

(deftest doctor-uses-the-registered-login-for-a-managed-model
  (let [home (fs/real-path (fs/create-temp-dir))
        cache (fs/path home ".codex/auth.json") settings (fs/path home "settings.json")]
    (try
      (fs/create-dirs (fs/parent cache))
      (doseq [[path data] [[cache {:auth_mode "chatgpt" :tokens {:account_id "local" :access_token "local-cache-only"}}]
                           [settings {:version 1 :providers [{:id "chatgpt" :protocol "chatgpt-subscription"
                                                            :models [{:id "custom-model"}]}]}]]]
        (spit (str path) (json/generate-string data))
        (fs/set-posix-file-permissions path "rw-------"))
      (let [checked (cli home {"DEEPSEEK_API_KEY" "ignored"
                               "QI_AGENT_PROVIDER_SETTINGS_FILE" (str settings)} "doctor" "--mode" "json")]
        (is (= 0 (:exit checked)))
        (is (= ["chatgpt" "custom-model" "present" "codex-auth-cache"]
               ((juxt :provider :model :credentials :credential-source) (result checked))))
        (is (not (str/includes? (str checked) "local-cache-only"))))
      (finally (fs/delete-tree home)))))

(deftest managed-response-errors-do-not-log-provider-echoes
  (let [home (fs/real-path (fs/create-temp-dir))
        settings (fs/path home "settings.json") log (str (fs/path home "session.jsonl"))
        received (atom [])
        stop (server/run-server
              (fn [{:keys [uri headers]}]
                (swap! received conj uri)
                {:status 200 :headers {"content-type" "text/event-stream"}
                 :body (str "data: " (json/generate-string {:type "response.failed"
                                                            :error {:message (get headers "authorization")}}) "\n\n")})
              {:ip "127.0.0.1" :port 0})]
    (try
      (spit (str settings) (json/generate-string
                            {:version 1 :providers [{:id "local" :protocol "openai-responses"
                                                     :baseUrl (str "http://127.0.0.1:" (:local-port (meta stop)) "/v1")
                                                     :apiKey "local-response-key" :models [{:id "local-model"}]}]}))
      (fs/set-posix-file-permissions settings "rw-------")
      (let [failed (cli home {"QI_AGENT_PROVIDER_SETTINGS_FILE" (str settings)}
                        "--provider" "local" "--mode" "json" "--session" log "--once" "hello")]
        (is (= 1 (:exit failed)))
        (is (= ["/v1/responses"] @received))
        (is (false? (:ok (result failed))))
        (is (not (str/includes? (str failed (slurp log)) "local-response-key"))))
      (finally (stop) (fs/delete-tree home)))))

(defn- profile! [file url default model session]
  (spit file (pr-str {:plugins [{:ns 'qi.plugins.session :config {:path session}}
                                {:ns 'qi.plugins.auth-store}
                                {:ns 'qi.plugins.model-registry :config {:default-provider default}}
                                {:ns 'qi.plugins.openai
                                 :config {:base-url url :provider-id :chosen :model model
                                          :api-key-env "LOCAL_KEY" :timeout-ms 3000}}
                                {:ns 'qi.plugins.provider-settings}
                                {:ns 'qi.plugins.runtime :config {:max-retries 0}}]})))

(deftest explicit-profile-and-continuation-use-only-the-selected-endpoint
  (let [home (fs/real-path (fs/create-temp-dir)) file (str (fs/path home "profile.edn"))
        log (str (fs/path home "session.jsonl")) calls (atom [])
        stop (server/run-server
              (fn [{:keys [body headers uri]}]
                (let [request (json/parse-string (slurp body) true)
                      auth (get headers "authorization")
                      status (cond (not= "Bearer local-accepted" auth) 401
                                   (= "wrong" (:model request)) 404
                                   :else 200)]
                  (swap! calls conj [uri (:model request) status
                                     (mapv :content (filter #(= "user" (:role %)) (:messages request)))])
                  (if (= status 200)
                    {:status 200 :headers {"content-type" "text/event-stream"}
                     :body (str "data: " (json/generate-string
                                          {:choices [{:delta {:content (if (= "empty" (:model request)) "" "42")}
                                                      :finish_reason "stop"}]}) "\n\ndata: [DONE]\n\n")}
                    {:status status :body (str "rejected credential " auth)})))
              {:ip "127.0.0.1" :port 0})
        url (str "http://127.0.0.1:" (:local-port (meta stop)) "/v1")
        run (fn [key & args] (apply cli home {"LOCAL_KEY" key "DEEPSEEK_API_KEY" "never-forward"}
                                    "--config" file "--mode" "json" args))]
    (try
      (profile! file url :chosen " " nil)
      (is (= 1 (:exit (run "local-accepted" "doctor"))))
      (profile! file url :missing "other" nil)
      (is (= 1 (:exit (run "local-accepted" "--once" "unselected"))))
      (profile! file url :chosen "local-model" log)
      (let [report (run "local-accepted" "doctor")]
        (is (= 0 (:exit report)))
        (is (= "chosen" (:provider (result report))))
        (is (not (fs/exists? log)))
        (is (= 1 (:exit (run "local-accepted" "doctor" "--once" "must never dispatch"))))
        (is (not (str/includes? (str report) "local-accepted"))))
      (is (empty? @calls))
      (let [failed (run "local-rejected" "--session" log "--once" "6 * 7?")
            data (get-in (result failed) [:error :data])
            id (:run-id data)]
        (is (= 1 (:exit failed)))
        (is (= ["failed" "provider-error" 401] ((juxt :status :reason :http-status) data)))
        (is (not (str/includes? (str failed (slurp log)) "local-rejected")))
        (is (str/includes? (:err failed) (str "--continue " id)))
        (is (= 1 (:exit (run "local-accepted" "--session" log "--continue" id "--once" "duplicate"))))
        (profile! file url :chosen "changed" log)
        (is (= 1 (:exit (run "local-accepted" "--session" log "--continue" id))))
        (profile! file url :chosen "local-model" log)
        (let [fixed (run "local-accepted" "--session" log "--continue" id)]
          (is (= 0 (:exit fixed)))
          (is (= ["42" "completed" "not-run"]
                 ((juxt :content :status :verification) (:result (result fixed))))))
        (is (= 1 (:exit (run "local-accepted" "--session" log "--continue" id))))
        (is (= 1 (count (filter #(= "agent/continuation" (:type (json/parse-string % true)))
                                (str/split-lines (slurp log)))))))
      (is (= (mapv (fn [status] ["/v1/chat/completions" "local-model" status ["6 * 7?"]]) [401 200]) @calls))
      (doseq [[model hint] [["wrong" "model ID"] ["empty" "terminal"]]]
        (profile! file url :chosen model nil)
        (let [failed (run "local-accepted" "--once" "6 * 7?")]
          (is (= 1 (:exit failed)))
          (is (false? (:ok (result failed))))
          (is (str/includes? (:err failed) hint))))
      (is (= 4 (count @calls)))
      (finally (stop) (fs/delete-tree home)))))
