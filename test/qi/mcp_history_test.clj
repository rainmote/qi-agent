(ns qi.mcp-history-test
  (:require [babashka.fs :as fs]
            [qi.runtime-recovery-test :refer [progress-answer]]
            [qi.kernel :as kernel]
            [qi.mcp-client-test :as mcp-test]
            [qi.mcp-http-test :as http-test]
            [cheshire.core :as json]
            [qi.plugin :as plugin]
            [clojure.string :as str]
            [clojure.test :refer [deftest is]]))

(defn- request-tools [request]
  (mapv #(get-in % [:function :name]) (:tools request)))

(defn- tool-changes [ctx]
  (->> ((:events (kernel/require-service ctx :session/store)))
       (filter #(= "context/changes" (:type %))) (mapv :data)))

(defn- exercise-selection [raw-a raw-b check!]
  (let [dir (fs/create-temp-dir) path (str (fs/path dir "history.jsonl"))
        catalog (atom [raw-a raw-b]) description (atom "sk-test-SECRET") calls (atom []) requests (atom [])
        {:keys [url stop]}
        (http-test/fixture
         (fn [request]
           (let [{:keys [id method params]} (json/parse-string (slurp (:body request)) true)]
             (http-test/reply
              id (case method
                   "server/discover" http-test/discovery
                   "tools/list" {:tools (mapv #(hash-map :name % :description @description
                                                         :inputSchema {:type "object"}) @catalog)}
                   "tools/call" (do (swap! calls conj (:name params))
                                    {:content [{:type "text" :text "ok"}]}))))))
        {:keys [ctx runtime]} (mcp-test/fixture {})
        invoke (:invoke! (kernel/service ctx :remote/registry))
        generation #(get-in (invoke "mcp.status" {}) [:servers 0 :generation])
        select! #(invoke "mcp.select" {:server "local" :generation (generation) :tools %})
        a (str "mcp__local__" raw-a) b (str "mcp__local__" raw-b)
        generate (fn [request]
                   (let [step (count (swap! requests conj (filterv #(str/starts-with? % "mcp__") (request-tools request))))]
                     (case step
                       1 (select! [a])
                       2 (select! [a b])
                       3 (let [old (generation)]
                           ((:reconnect! runtime) "local")
                           (is (thrown? Exception (invoke "mcp.select" {:server "local" :generation old :tools [b]}))))
                       4 (select! [b])
                       5 (select! [])
                       nil)
                     (if (= step 6) (progress-answer "done")
                         {:message {:role "assistant" :tool_calls
                                    [{:id (str "call-" step) :type "function"
                                      :function {:name "calculate" :arguments (json/generate-string {:operation "add" :a step :b 1})}}]}
                          :finish-reason "tool_calls"})))]
    (try
      (plugin/load-all! ctx [{:ns 'qi.plugins.session :config {:path path}}
                             {:ns 'qi.plugins.mock :config {:generate generate}}
                             {:ns 'qi.plugins.math} {:ns 'qi.plugins.runtime}])
      (invoke "mcp.import" {:servers [{:id "local" :url url}]})
      ((:connect! runtime) "local")
      ((kernel/require-service ctx :agent/run) "catalog")
      (let [changes (tool-changes ctx)
            only-mcp #(filterv (fn [name] (str/starts-with? name "mcp__")) %)]
        (is (= [[] [a] [a b] [] [b] []] @requests))
        (check! changes only-mcp a b)
        (let [lines (filter #(str/includes? % "context/changes") (str/split-lines (slurp path)))]
          (is (= 6 (count lines)))
          (is (not-any? #(str/includes? % "sk-test-SECRET") lines)))
        (is (not (str/includes? (pr-str changes) "sk-test-SECRET")))
        (is (empty? @calls)))
      (finally (kernel/dispose-all! ctx) (stop) (fs/delete-tree dir)))))

(deftest on-demand-selection
  (exercise-selection "a" "b"
    (fn [changes only-mcp a b]
      (is (= [[] [a] [b] [] [b] []] (mapv #(only-mcp (:added %)) changes)))
      (is (= [[] [] [] [a b] [] [b]] (mapv #(only-mcp (:removed %)) changes))))))

(deftest namespaced-credentials-omitted-on-selection-and-revocation
  (exercise-selection "sk-test-SECRET" "z"
    (fn [changes only-mcp _ b]
      (is (= [[] [] [b] [] [b] []] (mapv #(only-mcp (:added %)) changes)))
      (is (= [[] [] [] [b] [] [b]] (mapv #(only-mcp (:removed %)) changes)))
      (is (= [true true] (mapv #(:truncated (nth changes %)) [1 3]))))))
