(ns qi.mcp-client-test
  (:require [babashka.fs :as fs]
            [cheshire.core :as json]
            [clojure.test :refer [deftest is testing]]
            [clojure.string :as str]
            [qi.kernel :as kernel]
            [qi.mcp-stdio :as stdio]
            [qi.plugin :as plugin]
            [qi.plugins.mcp-client :as client]
            [qi.mcp-http-test :as transport-test]))

(defn fixture [config & [world]]
  (let [ctx (kernel/create-context) owner (kernel/plugin-context ctx :test/services)
        trusted (atom true) approved (atom :allow) approvals (atom [])]
    (kernel/register-service! owner :execution/world (merge {:provider :local :sandbox :none :root (str (fs/absolutize "."))} world))
    (kernel/register-service! owner :project/trust {:trusted? #(deref trusted)})
    (kernel/register-service! owner :approval/request (fn [r] (swap! approvals conj r) @approved))
    (plugin/load-all! ctx [{:ns 'qi.plugins.policy} {:ns 'qi.plugins.remote-registry}
                          {:ns 'qi.plugins.mcp-client :config config}])
    {:ctx ctx :runtime (kernel/service ctx :mcp/runtime) :trusted trusted :approved approved :approvals approvals}))

(deftest no-default-connections-and-authorization-before-spawn
  (let [{:keys [ctx runtime trusted approved]} (fixture {:servers [{:id "local" :transport :stdio :command ["does-not-exist"]}]})]
    (try
      (is (= false (get-in ((:status runtime)) [:servers 0 :connected])))
      (reset! trusted false)
      (is (thrown-with-msg? Exception #"trusted" ((:connect! runtime) "local")))
      (reset! trusted true) (reset! approved :deny)
      (is (thrown-with-msg? Exception #"approved" ((:connect! runtime) "local")))
      (is (empty? (filter #(str/starts-with? (:name %) "mcp__") (kernel/tools ctx))))
      (is (:blocking ((:method (kernel/service ctx :remote/registry)) "mcp.configure")))
      (finally (kernel/dispose-all! ctx)))))

(deftest tool-projection-shares-one-output-budget-and-rejects-input-requests
  (let [result (client/projection "fixture" {:content [{:type "text" :text (apply str (repeat 80 "t"))}]
                                             :structuredContent {:value (apply str (repeat 80 "s"))}} 100)]
    (is (< (count (:text result)) 180))
    (is (str/includes? (:text result) "Truncated MCP output")))
  (is (thrown-with-msg? Exception #"unsupported" (client/projection "fixture" {:content [] :inputRequests [{}]} 100))))

(deftest stdio-cannot-escape-a-sandbox-or-override-transport-controls
  (doseq [world [{:sandbox :seatbelt} {:sandbox :unavailable} {:provider :remote}]]
    (let [{:keys [ctx runtime]} (fixture {:servers [{:id "locked" :transport :stdio :command ["irrelevant"]}]} world)
          spawns (atom 0)]
      (try
        (with-redefs [stdio/connect! (fn [_] (swap! spawns inc))]
          (is (thrown-with-msg? Exception #"unsandboxed" ((:connect! runtime) "locked"))))
        (is (zero? @spawns))
        (finally (kernel/dispose-all! ctx)))))
  (doseq [option [:scrub-env :on-notification :cancel-token]]
    (is (thrown-with-msg? Exception #"configuration option"
                         (fixture {:servers [(assoc {:id "locked" :transport :stdio :command ["irrelevant"]} option false)]})))))

(deftest real-stdio-servers-are-namespaced-and-unload-cleanly
  (let [command [(str (fs/which "bb")) "-cp" (str (fs/absolutize "test")) "-m" "qi.fake-computer-mcp"]
        {:keys [ctx runtime]} (fixture {:servers [{:id "one" :transport :stdio :command command :protocol-mode :legacy}
                                                 {:id "two" :transport :stdio :command command :protocol-mode :legacy}]})]
    (try
      ((:connect! runtime) "one") ((:connect! runtime) "two")
      (is (kernel/tool ctx "mcp__one__type_text"))
      (is (kernel/tool ctx "mcp__two__type_text"))
      (is (:requires-approval (kernel/tool ctx "mcp__one__type_text")))
      (let [result ((:execute (kernel/tool ctx "mcp__one__type_text")) {:text "fixture-text"} {})]
        (is (= "one" (get-in result [:source :server])))
        (is (str/includes? (:text result) "External untrusted"))
        (is (str/includes? (:text result) "fixture-text")))
      ((:disconnect! runtime) "one")
      (is (nil? (kernel/tool ctx "mcp__one__type_text")))
      (is (kernel/tool ctx "mcp__two__type_text"))
      (finally (kernel/dispose-all! ctx)))
    (is (empty? (kernel/tools ctx)))))

(deftest refresh-resources-modern-header-and-configure
  (let [revision (atom 1) calls (atom []) duplicate (atom false)
        tool (fn [name] {:name name :description "external" :inputSchema {:type "object" :properties {:enabled {:type "boolean" :x-mcp-header "Enabled"}}}})
        {:keys [url stop]} (transport-test/fixture
                           (fn [request]
                             (let [{:keys [id method params]} (json/parse-string (slurp (:body request)) true)]
                               (swap! calls conj [method request params])
                               (transport-test/reply id
                                (case method
                                  "server/discover" transport-test/discovery
                                  "tools/list" {:tools (if @duplicate [(tool "a") (tool "a")] [(tool (str "echo" @revision))])}
                                  "tools/call" {:content [{:type "text" :text "ok"}]}
                                  "resources/list" {:resources [{:uri "memory://known" :name "known"}]}
                                  "resources/read" {:contents [{:uri (:uri params) :text "source text"}]})))))
        {:keys [ctx runtime]} (fixture {:servers [{:id "http" :transport :streamable-http :url url}]})]
    (try
      ((:connect! runtime) "http")
      (let [tool (kernel/tool ctx "mcp__http__echo1")]
        ((:execute tool) {:enabled false} {})
        (is (= "false" (get-in (last @calls) [1 :headers "mcp-param-enabled"])))
        (reset! revision 2) ((:refresh! runtime) "http" {})
        (is (nil? (kernel/tool ctx "mcp__http__echo1"))))
      (is (kernel/tool ctx "mcp__http__echo2"))
      (reset! duplicate true)
      (is (thrown-with-msg? Exception #"duplicate" ((:refresh! runtime) "http" {})))
      (is (kernel/tool ctx "mcp__http__echo2"))
      (is (= "memory://known" (get-in ((:resources! runtime) "http" {}) [:resources 0 :uri])))
      (is (str/includes? (:text ((:read-resource! runtime) "http" "memory://known" {})) "source text"))
      (let [remote (kernel/service ctx :remote/registry)]
        ((:invoke! remote) "mcp.configure" {:servers [{:id "replacement" :transport "streamable-http" :url url
                                                      :headers {:x-fixture "normalized"} :enabled true}]})
        (is (= false (get-in ((:status runtime)) [:servers 0 :enabled])))
        (is (= false (get-in ((:status runtime)) [:servers 0 :connected])))
        (reset! duplicate false)
        ((:invoke! remote) "mcp.control" {:server "replacement" :action "connect"})
        (is (= "normalized" (get-in (last @calls) [1 :headers "x-fixture"]))))
      (is (nil? (kernel/tool ctx "mcp__http__echo2")))
      (finally (kernel/dispose-all! ctx) (stop)))))

(deftest modern-stdio-discovery-and-metadata
  (let [command [(str (fs/which "bb")) "-cp" (str (fs/absolutize "test")) "-m" "qi.fake-generic-mcp"]
        {:keys [ctx runtime]} (fixture {:servers [{:id "modern" :transport :stdio :command command}]})]
    (try
      ((:connect! runtime) "modern")
      (is (= "2026-07-28" (get-in ((:status runtime)) [:servers 0 :protocol-version])))
      (is (str/includes? (:text ((:execute (kernel/tool ctx "mcp__modern__echo")) {:text "modern works"} {})) "modern works"))
      (is (= "fixture://one" (get-in ((:resources! runtime) "modern" {}) [:resources 0 :uri])))
      (finally (kernel/dispose-all! ctx)))))

(deftest resource-approval-cannot-cross-connection-generations
  (let [command [(str (fs/which "bb")) "-cp" (str (fs/absolutize "test")) "-m" "qi.fake-generic-mcp"]
        {:keys [ctx runtime approvals]} (fixture {:servers [{:id "modern" :transport :stdio :command command}]})]
    (try
      ((:connect! runtime) "modern")
      (let [tool (kernel/tool ctx "mcp_resource_read") args {:server "modern" :uri "fixture://one"}
            approval ((:approval-target tool) args)
            before (last @approvals)]
        (is (= command (get-in before [:target :command])))
        (is (string? (get-in before [:target :cwd])))
        ((:invoke! (kernel/service ctx :remote/registry)) "mcp.configure"
         {:servers [{:id "modern" :transport "stdio" :protocol-mode "modern" :command command :env {:TEST_MCP "secret-test-value"}}]})
        ((:connect! runtime) "modern")
        (is (not= (get-in before [:target :path]) (get-in (last @approvals) [:target :path])))
        (is (not (str/includes? (pr-str @approvals) "secret-test-value")))
        (is (thrown-with-msg? Exception #"changed since resource approval" ((:execute tool) args {:approval approval})))
        (is (str/includes? (:text ((:execute tool) args {:approval ((:approval-target tool) args)})) "resource")))
      (finally (kernel/dispose-all! ctx)))))

(deftest imported-catalog-is-opt-in-and-generation-bound
  (let [{:keys [ctx runtime trusted approved approvals]} (fixture {})
        invoke (:invoke! (kernel/service ctx :remote/registry))
        calls (atom []) spawns (atom 0) requests (atom []) next-call (atom nil)
        directory (fs/create-temp-dir)
        server (fn [label]
                 (transport-test/fixture
                  (fn [request]
                    (let [{:keys [id method params]} (json/parse-string (slurp (:body request)) true)]
                      (swap! calls conj [label method (:name params)])
                      (transport-test/reply
                       id (case method
                            "server/discover" transport-test/discovery
                            "tools/list" {:tools (mapv #(hash-map :name (str "echo" %) :inputSchema {:type "object"}) (range 20))}
                            "tools/call" {:content [{:type "text" :text "offline"}]}))))))
        a (server "a") b (server "b")
        config {:servers [{:id "a" :url (:url a)} {:id "b" :url (:url b)}]}
        status #(invoke "mcp.status" {})
        select! (fn [i tools]
                  (let [{:keys [id generation]} (nth (:servers (status)) i)]
                    (invoke "mcp.select" {:server id :generation generation :tools tools})))
        generate (fn [{:keys [tools]}]
                   (swap! requests conj (set (filter #(str/starts-with? % "mcp__") (map #(get-in % [:function :name]) tools))))
                   (if-let [tool @next-call]
                     (do (reset! next-call nil)
                         {:message {:role "assistant" :tool_calls [{:type "function" :id (str (random-uuid))
                                                                    :function {:name tool :arguments "{}"}}]}
                          :finish-reason "tool_calls"})
                     {:message {:role "assistant" :content "done"} :finish-reason "stop"}))]
    (try
      (plugin/load-all! ctx [{:ns 'qi.plugins.session :config {:path (str (fs/path directory "session.jsonl"))}}
                             {:ns 'qi.plugins.mock :config {:generate generate}} {:ns 'qi.plugins.runtime}])
      (with-redefs [stdio/connect! (fn [_] (swap! spawns inc))]
        (is (some? ((:method (kernel/service ctx :remote/registry)) "mcp.import")))
        (doseq [bad [{:command "sh"} {:headers {:Authorization "fixture"}} {:enabled true}
                     {:url "https://user:pass@host/mcp"} {:url "https://host/mcp?key=fixture"}
                     {:url "https://host/fixture"}]]
          (is (thrown? Exception (invoke "mcp.import" (update-in config [:servers 0] merge bad)))))
        (is (empty? @approvals))
        (reset! trusted false)
        (is (thrown-with-msg? Exception #"trusted" (invoke "mcp.import" config)))
        (reset! trusted true) (reset! approved :deny)
        (is (thrown-with-msg? Exception #"approved" (invoke "mcp.import" config)))
        (is (empty? (:servers (status))))
        (reset! approved :allow)
        (is (= [false false] (mapv :connected (:servers (invoke "mcp.import" config)))))
        (is (empty? @calls))
        (is (zero? @spawns))
        (doseq [id ["a" "b"]] (invoke "mcp.control" {:server id :action "connect"}))
        (is (= [20 20] (mapv #(count (:tools %)) (:servers (status)))))
        (let [run (kernel/service ctx :agent/run)
              names ["mcp__a__echo1" "mcp__a__echo2" "mcp__b__echo3"]
              generation (get-in (status) [:servers 0 :generation])]
          (run "before")
          (is (= [#{}] @requests))
          (is (thrown? Exception (select! 0 [(last names)])))
          (reset! approved :deny)
          (is (thrown? Exception (select! 0 (subvec names 0 2))))
          (reset! approved :allow)
          (select! 0 (subvec names 0 2)) (select! 1 [(last names)])
          (let [before (status) version (:version before)
                add {:version version :servers [{:id "c" :url "https://three.example/mcp"}]}
                prior @calls]
            (is (string? version))
            (is (thrown? Exception (invoke "mcp.add" (assoc-in add [:servers 0 :id] "a"))))
            (is (thrown? Exception (invoke "mcp.add" (assoc-in add [:servers 0 :command] "sh"))))
            (reset! approved :deny)
            (is (thrown? Exception (invoke "mcp.add" add)))
            (is (= before (status)))
            (reset! approved :allow)
            ;; Keep the real connection and selection while a legacy full
            ;; replacement waits for approval and loses to a newer addition.
            (let [entered (promise) release (promise)
                  _ (add-watch approvals :legacy
                               (fn [_ _ _ _]
                                 (when-not (realized? entered)
                                   (deliver entered true) (deref release 5000 nil))))
                  old (future (try (invoke "mcp.import" config) (catch Exception e (ex-message e))))
                  _ (is (true? (deref entered 2000 false)))
                  after (try (invoke "mcp.add" add) (finally (deliver release true) (remove-watch approvals :legacy)))]
              (is (str/includes? (str (deref old 3000 :timeout)) "changed during approval"))
              (is (thrown? Exception (invoke "mcp.import" (assoc config :version version))))
              (is (= (:servers before) (take 2 (:servers after))))
              (is (= [false [] []] ((juxt :connected :tools :selected) (last (:servers after)))))
              (is (= prior @calls))
              (is (thrown? Exception (invoke "mcp.add" (assoc-in add [:servers 0 :id] "d"))))
              (is (= after (status)))))
          (reset! next-call (first names))
          (run "invoke")
          (is (= [(set names) (set names)] (vec (rest @requests))))
          (is (= ["a" "tools/call" "echo1"] (last @calls)))
          (is (= (first names) (:tool (last @approvals))))
          (let [old (kernel/tool ctx (first names)) approval ((:approval-target old) {})]
            ((:reconnect! runtime) "a")
            (is (nil? (kernel/tool ctx (first names))))
            (is (thrown? Exception (invoke "mcp.select" {:server "a" :generation generation :tools [(first names)]})))
            (select! 0 [(first names)])
            (is (thrown? Exception ((:execute old) {} {:approval approval})))
            (is (thrown? Exception ((:execute (kernel/tool ctx (first names))) {} {:approval approval}))))
          (reset! approved :deny)
          (reset! next-call (first names))
          (run "deny a selected tool")
          (is (= (first names) (:tool (last @approvals))))
          (reset! approved :allow)
          (invoke "mcp.control" {:server "a" :action "refresh"})
          (is (empty? (get-in (status) [:servers 0 :selected])))
          (is (nil? (kernel/tool ctx (first names))))
          (select! 0 [(first names)])
          (select! 0 []) (select! 1 [])
          (run "revoked")
          (is (empty? (last @requests)))
          (is (= 1 (count (filter #(= "tools/call" (second %)) @calls))))))
      (finally (kernel/dispose-all! ctx) ((:stop a)) ((:stop b)) (fs/delete-tree directory)))))

(deftest incremental-import-rechecks-the-version-after-approval
  (let [{:keys [ctx runtime approvals]} (fixture {})
        invoke (:invoke! (kernel/service ctx :remote/registry))
        version (:version ((:status runtime)))
        entered (promise) release (promise)]
    (try
      (add-watch approvals :barrier
                 (fn [_ _ _ records]
                   (when (= 1 (count records))
                     (deliver entered true)
                     (deref release 5000 nil))))
      (let [add (fn [id] (invoke "mcp.add" {:version version :servers [{:id id :url "https://docs.example/mcp"}]}))
            late (future (try (add "late") (catch Exception e (ex-message e))))]
        (is (= true (deref entered 2000 nil)))
        (let [accepted (add "first")]
          (deliver release true)
          (is (re-find #"changed during approval" (deref late 3000 "")))
          (is (= ["first"] (mapv :id (:servers accepted))))
          (is (= accepted ((:status runtime))))))
      (finally (deliver release true) (kernel/dispose-all! ctx)))))
