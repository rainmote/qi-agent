(ns qi.ptc-test
  (:require [babashka.fs :as fs]
            [cheshire.core :as json]
            [clojure.string :as str]
            [clojure.test :refer [deftest is]]
            [qi.kernel :as kernel]
            [qi.plugin :as plugin]
            [qi.presets :as presets]))

(defn- call [id name args]
  {:id id :type "function" :function {:name name :arguments (json/generate-string args)}})

(defn- program [id code & [timeout-ms]]
  (call id "run_code" (cond-> {:description "Check workspace data" :code code}
                        timeout-ms (assoc :timeoutMs timeout-ms))))

(defn- with-programs [batches extra-plugins check!]
  (let [root (fs/create-temp-dir)
        requests (atom [])
        responses (concat (for [calls batches]
                            {:message {:role "assistant" :tool_calls calls} :finish-reason "tool_calls"})
                          [{:message {:role "assistant" :content "done"} :finish-reason "stop"}])
        config {:plugins (vec (concat
                               [{:ns 'qi.plugins.session :config {:ephemeral true}}
                                {:ns 'qi.plugins.mock
                                 :config {:generate #(nth responses (dec (count (swap! requests conj %))))}}
                                {:ns 'qi.plugins.execution-world :config {:root (str root) :sandbox :unavailable}}
                                {:ns 'qi.plugins.tools}]
                               (extra-plugins root)
                               [{:ns 'qi.plugins.runtime :config {:tool-mode :ptc :system-prompt "test"}}]))}]
    (try
      (let [ctx (plugin/boot! config)]
        (try (check! ctx root requests)
             (finally (kernel/dispose-all! ctx))))
      (finally (fs/delete-tree root)))))

(defn- run-and-read! [ctx requests]
  ((kernel/require-service ctx :agent/run) "Check data")
  (vec (filter #(= "tool" (:role %)) (:messages (last @requests)))))

(deftest shipped-ptc-is-the-standard-profile-with-program-presentation
  (let [registry (presets/create-registry {:system-roots ["presets"] :user-root "/dev/null/missing"})
        standard (presets/read-preset registry "standard")
        ptc (presets/read-preset registry "ptc")]
    (is (:valid (presets/validate-preset! registry "ptc")))
    (is (= (update standard :plugins
                   #(mapv (fn [spec] (cond-> spec (= 'qi.plugins.runtime (:ns spec))
                                      (assoc-in [:config :tool-mode] :ptc))) %))
           ptc))))

(deftest ptc-dispatches-tools-and-returns-only-selected-results
  (with-programs
    [[(program "summary"
               (str "const rows = await Promise.all(['a','b'].map(path => tools.read({path})));"
                    "const totals: number[] = rows.map(r => Number(r.content.split(' ')[0]));"
                    "await tools.write({path:'sum',content:String(totals.reduce((a,b)=>a+b))});"
                    "inspect(totals.length, (await tools.read({path:'sum'})).content);"))]
     [(call "forged" "write" {:path "forged" :content "no"})
      (program "isolation" "inspect(typeof totals, typeof process, typeof require, typeof tools.run_code);")]]
    (constantly [])
    (fn [ctx root requests]
      (spit (str (fs/path root "a")) "3 private-intermediate")
      (spit (str (fs/path root "b")) "5 private-intermediate")
      (let [[summary forged isolation] (run-and-read! ctx requests)
            request (first @requests)
            events ((:events (kernel/require-service ctx :session/store)))
            children (filter #(= "summary" (get-in % [:data :parent-call-id])) events)]
        (is (= ["run_code"] (mapv #(get-in % [:function :name]) (:tools request))))
        (is (str/includes? (:system-prompt request) "\"read\"(args:"))
        (is (= "2\n8" (:content summary)))
        (is (= "8" (slurp (str (fs/path root "sum")))))
        (is (:is-error forged))
        (is (not (fs/exists? (fs/path root "forged"))))
        (is (= "undefined\nundefined\nundefined\nundefined" (:content isolation)))
        (is (= 4 (count (filter #(= "tool/start" (:type %)) children))))
        (is (= 4 (count (filter #(= "tool/result" (:type %)) children))))
        (is (= 3 (count (filter #(= "tool" (:role %)) (:messages (last @requests))))))
        (is (not (str/includes? (pr-str (:messages (last @requests))) "private-intermediate")))))))

(deftest ordinary-denials-and-invalid-arguments-are-catchable
  (with-programs
    [[(program "denied"
               (str "for(const f of [()=>tools.write({path:'x',content:'x'}),()=>tools.read({})]){"
                    "try{await f();}catch(e){inspect(e instanceof ToolCallError,e.toolName);}}"))]]
    (constantly [{:ns 'qi.plugins.approval :config {:mode :deny}}
                 {:ns 'qi.plugins.policy :config {:approval-tools ["write"]}}])
    (fn [ctx root requests]
      (let [[result] (run-and-read! ctx requests)
            events ((:events (kernel/require-service ctx :session/store)))]
        (is (= "true\nwrite\ntrue\nread" (:content result)))
        (is (not (fs/exists? (fs/path root "x"))))
        (is (some #(and (= "approval/decision" (:type %))
                        (= "write" (get-in % [:data :tool]))
                        (= :deny (get-in % [:data :decision]))) events))))))

(deftest output-and-time-are-bounded-without-replaying-effects
  (with-programs
    [[(program "large" "inspect('x'.repeat(40000)); await tools.write({path:'once',content:'1',append:true});")]
     [(program "timeout" "while(true){}" 400)]
     [(program "failed" "inspect('before failure'); throw Error('failed on purpose');")]
     [(program "next" "inspect((await tools.read({path:'once'})).content);")]]
    (constantly [])
    (fn [ctx _ requests]
      (let [[large timed failed next] (run-and-read! ctx requests)]
        (is (<= (count (:content large)) 16500))
        (is (str/includes? (:content large) "truncated"))
        (is (:is-error timed))
        (is (re-find #"timed out|interrupted" (:content timed)))
        (is (:is-error failed))
        (is (str/includes? (:content failed) "before failure"))
        (is (str/includes? (:content failed) "failed on purpose"))
        (is (= "1" (:content next)))))))

(deftest denial-can-terminate-the-outer-run
  (with-programs
    [[(program "terminate" "try {await tools.write({path:'x',content:'x'})}catch{}; inspect('ignored');")]]
    (constantly [{:ns 'qi.plugins.policy :config {:deny-tools ["write"] :terminate-on-deny true}}])
    (fn [ctx root requests]
      (is (thrown-with-msg? Exception #"terminated" ((kernel/require-service ctx :agent/run) "test")))
      (is (= 1 (count @requests)))
      (is (not (fs/exists? (fs/path root "x")))))))

(deftest plan-mode-allows-program-reads-and-checks-every-nested-write
  (with-programs
    [[(program "open" "await tools.planning({action:'create',title:'Review',steps:[{id:'a',title:'Read'}]});")]
     [(program "inspect-plan"
               (str "inspect((await tools.planning({action:'show'})).plan.status);"
                    "try{await tools.write({path:'blocked',content:'no'});}catch(e){inspect(e.toolName);}"))]]
    (fn [root] [{:ns 'qi.plugins.durable-state :config {:root (str root)}}
                {:ns 'qi.plugins.planning}])
    (fn [ctx root requests]
      (let [[created checked] (run-and-read! ctx requests)]
        (is (not (:is-error created)))
        (is (= "draft\nwrite" (:content checked)))
        (is (not (fs/exists? (fs/path root "blocked"))))))))

(deftest a-caught-budget-error-cannot-admit-more-work
  (with-programs
    [[(program "limit"
               (str "try {await Promise.all(Array.from({length:100},()=>tools.read({})));} catch{}"
                    "await tools.write({path:'overflow',content:'no'});") 2000)]]
    (constantly [])
    (fn [ctx root requests]
      (let [[result] (run-and-read! ctx requests)]
        (is (:is-error result))
        (is (str/includes? (:content result) "allowance of 34"))
        (is (not (fs/exists? (fs/path root "overflow"))))))))

(deftest cancel-during-approval-retires-the-program-and-its-queued-calls
  (with-programs
    [[(program "cancel" "await Promise.all(['one','two'].map(path => tools.write({path,content:'no'})));")]]
    (constantly [{:ns 'qi.plugins.remote-registry}
                 {:ns 'qi.plugins.remote-interaction}
                 {:ns 'qi.plugins.approval :config {:mode :ask}}
                 {:ns 'qi.plugins.policy :config {:approval-tools ["write"]}}])
    (fn [ctx root _]
      (let [pending (promise)
            observer (kernel/plugin-context ctx :ptc-test/observer)
            _ (kernel/on! observer :tool.execution/confirming (fn [_ event] (deliver pending event)))
            running (future (try ((kernel/require-service ctx :agent/run) "test")
                                 (catch Exception e (ex-data e))))]
        (is (= "write" (:name (deref pending 5000 nil))))
        ((kernel/require-service ctx :agent/cancel))
        (is (:cancelled (deref running 5000 {})))
        (is (not-any? #(fs/exists? (fs/path root %)) ["one" "two"]))
        (let [events ((:events (kernel/require-service ctx :session/store)))]
          (is (= 1 (count (filter #(and (= "tool/call" (:type %)) (= "write" (get-in % [:data :name]))) events))))
          (is (not-any? #(and (= "tool/start" (:type %)) (= "write" (get-in % [:data :name]))) events)))))))

(deftest inspect-honors-the-tool-renderer-and-selected-images
  (with-programs
    [[(program "pic" "const pic = await tools.photo({}); inspect(pic); inspect({...pic});")]
     [(program "hidden-pic" "await tools.photo({}); inspect('summary only');")]]
    (constantly [])
    (fn [ctx _ requests]
      (let [image {:url "data:image/png;base64,AAAA"}
            owner (kernel/plugin-context ctx :ptc-test/photo)]
        (kernel/register-tool! owner {:name "photo" :description "Fixture image"
                                      :parameters {:type "object"}
                                      :execute (fn [_ _] {:id "photo" :images [image]})
                                      :result-images (fn [_ value] (:images value))
                                      :render (fn [_ _] "Photo taken")})
        (let [[shown hidden] (run-and-read! ctx requests)]
          (is (= "Photo taken\n{\"id\":\"photo\"}" (:content shown)))
          (is (= [image] (:images shown)))
          (is (= "summary only" (:content hidden)))
          (is (empty? (:images hidden))))))))

(deftest independent-reads-overlap-and-writes-form-barriers
  (with-programs
    [[(program "batch"
               (str "const [a,b,,c]=await Promise.all([tools.read({path:'x'}),tools.read({path:'x'}),"
                    "tools.write({path:'x',content:'after'}),tools.read({path:'x'})]);"
                    "inspect([a.content,b.content,c.content]);"))]]
    (constantly [])
    (fn [ctx root requests]
      (spit (str (fs/path root "x")) "before")
      (let [observer (kernel/plugin-context ctx :ptc-test/concurrency)
            entered (atom 0) together (promise) active (atom 0)]
        (kernel/intercept!
         observer :tool/execute 0
         (fn [_ {:keys [execution] :as request} next]
           (case (:name execution)
             "read" (do (swap! active inc)
                        (try (when (= 2 (swap! entered inc)) (deliver together true))
                             (is (true? (deref together 3000 false)))
                             (next request)
                             (finally (swap! active dec))))
             "write" (do (is (zero? @active)) (next request))
             (next request))))
        (is (= "[\"before\",\"before\",\"after\"]" (:content (first (run-and-read! ctx requests)))))))))

(deftest ptc-retry-refreshes-bindings-without-exposing-native-tools
  (let [requests (atom [])
        generate (fn [request]
                   (if (= 1 (count (swap! requests conj request)))
                     (throw (ex-info "Temporary failure" {:status 503}))
                     {:message {:role "assistant" :content "recovered"} :finish-reason "stop"}))
        ctx (plugin/boot! {:plugins [{:ns 'qi.plugins.session :config {:ephemeral true}}
                                     {:ns 'qi.plugins.mock :config {:generate generate}}
                                     {:ns 'qi.plugins.runtime :config {:tool-mode :ptc :retry-delay-ms 1}}]})
        observer (kernel/plugin-context ctx :ptc-test/retry)]
    (try
      (kernel/on! observer :agent/retry
                  (fn [_ _]
                    (kernel/register-tool! observer
                      {:name "late_read" :description "Available on retry" :parameters {:type "object"}
                       :execute (fn [_ _] (throw (ex-info "Unexpected dispatch" {})))})))
      (is (= "recovered" (:content ((kernel/require-service ctx :agent/run) "test"))))
      (is (= [["run_code"] ["run_code"]]
             (mapv (fn [request] (mapv #(get-in % [:function :name]) (:tools request))) @requests)))
      (is (= [false true] (mapv #(str/includes? (:system-prompt %) "late_read") @requests)))
      (let [events ((:events (kernel/require-service ctx :session/store)))
            changes (mapv :data (filter #(= "context/changes" (:type %)) events))]
        (is (= 1 (count (filter #(= "context/snapshot" (:type %)) events))))
        (is (= [["run_code"] []] (mapv :added changes)))
        (is (= ["ptc"] (:changed (last changes)))))
      (finally (kernel/dispose-all! ctx)))))
