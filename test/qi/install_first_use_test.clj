(ns qi.install-first-use-test
  "Run independently with bb -cp src:plugins:test -e \"(require 'qi.install-first-use-test) (clojure.test/run-tests 'qi.install-first-use-test)\"."
  (:require [babashka.fs :as fs]
            [babashka.process :as process]
            [clojure.edn :as edn]
            [clojure.java.io :as io]
            [clojure.string :as str]
            [clojure.test :refer [deftest is testing]]
            [qi.install :as install]))

(defn- git-test! [directory & arguments]
  (-> (apply process/shell {:dir (str directory) :out :string :err :string}
             "git" arguments)
      :out
      str/trim))

(defn- write-test-file! [root path value]
  (let [file (io/file (str root) path)]
    (.mkdirs (.getParentFile file))
    (spit file value)
    file))

(defn- fake-release-build! [stage]
  (let [binary (write-test-file! stage
                                 "apps/tui-rs/target/release/qi-agent"
                                 "test-binary")]
    (.setExecutable binary true false)
    binary))

(deftest installer-honors-an-isolated-home-and-explains-missing-tools
  (let [root (fs/real-path (fs/create-temp-dir {:prefix "qi home ' "}))
        bb (str (fs/which "bb"))
        run (fn [& args]
              @(process/process (into [bb (str "-Duser.home=" (fs/path root "other"))] args)
                                {:env {"HOME" (str root) "PATH" (str root)}
                                 :out :string :err :string}))]
    (try
      (let [result (run "-e" (str "(require 'qi.install) "
                                  "(prn ((ns-resolve 'qi.install 'resolved-layout) {}))"))]
        (is (zero? (:exit result)) (:err result))
        (is (= {:data-dir (str (fs/path root ".qi-agent"))
                :install-dir (str (fs/path root ".qi-agent/app"))
                :bin-dir (str (fs/path root ".local/bin"))}
               (edn/read-string (:out result)))))
      (let [result (run "install")]
        (is (pos? (:exit result)))
        (is (str/includes? (:err result) "git-scm.com"))
        (is (not (fs/exists? (fs/path root ".qi-agent")))))
      (finally (fs/delete-tree root)))))

(deftest installer-builds-in-the-stage-even-with-a-shared-cargo-target
  (let [root (fs/real-path (fs/create-temp-dir {:prefix "qi build "}))
        shared (fs/create-dirs (fs/path root "shared target"))
        env {"HOME" (str root) "PATH" (str root) "CARGO_TARGET_DIR" (str shared)}
        build #(deref (process/process [(str (fs/which "bb")) "tui-build"]
                                       {:env env :out :string :err :string}))]
    (try
      (let [result (build)]
        (is (pos? (:exit result)))
        (is (str/includes? (:err result) "rustup.rs")))
      (doseq [tool ["cargo" "rustc"]]
        (.setExecutable
         (write-test-file! root tool
                           (str "#!/bin/sh\nif [ \"$1\" = --version ]; then echo '" tool
                                " 1.89.0'; else printf '%s\\n' \"$@\"; fi\n")) true false))
      (let [result (build)]
        (is (zero? (:exit result)) (:err result))
        (is (str/includes? (:out result) "--locked"))
        (is (str/includes? (:out result) "--target-dir\napps/tui-rs/target")))
      (finally (fs/delete-tree root)))))

(deftest installed-web-starts-in-the-callers-workspace-without-rebuilding-rust
  (let [root (fs/real-path (fs/create-temp-dir {:prefix "qi web ' "}))
        app (fs/path root "managed app")
        workspace (fs/create-dirs (fs/path root "my workspace"))
        bin (fs/create-dirs (fs/path root "bin"))
        executable! (fn [path text]
                      (let [file (write-test-file! root path (str "#!/bin/sh\n" text))]
                        (.setExecutable file true false)))
        launcher (str (fs/path bin "qi-agent"))
        run (fn [path & args]
              @(process/process (into [launcher] args)
                                {:dir (str workspace) :env {"HOME" (str root) "PATH" path}
                                 :out :string :err :string}))
        path (str bin ":/usr/bin:/bin")]
    (try
      (fs/create-dirs (fs/path app "scripts"))
      (fs/copy "scripts/web.sh" (fs/path app "scripts/web.sh"))
      (spit launcher (install/launcher-script (str app) (str root) (str bin)))
      (.setExecutable (io/file launcher) true false)
      (is (str/includes? (:err (run (str bin) "web")) "babashka.org"))
      (executable! "bin/bb" "[ \"$1\" = --version ] && echo 'babashka v1.13.219' || exit 9")
      (executable! "managed app/apps/tui-rs/target/release/qi-agent" "exit 0")
      (executable! "bin/node" "if [ \"$1\" = --version ]; then echo v22.12.0; else printf '%s\\n' \"$@\"; fi")
      (executable! "bin/npm" (str "printf '%s\\n' \"$*\" >> calls\n"
                                  "if [ \"$1\" = ci ]; then mkdir -p node_modules/.bin; "
                                  "touch node_modules/.bin/vite node_modules/.bin/tsx; "
                                  "chmod +x node_modules/.bin/*; fi"))
      (doseq [_ (range 2)]
        (let [result (run path "web" "--port" "3091")]
          (is (zero? (:exit result)) (:err result))
          (is (str/includes? (:out result) (str "--workspace\n" workspace "\n--port\n3091")))))
      (let [calls (slurp (str (fs/path app "calls")))]
        (is (= 1 (count (re-seq #"(?m)^ci\b" calls))))
        (is (= 2 (count (re-seq #"run web:build" calls)))))
      (fs/delete (fs/path app "node_modules/.bin/tsx"))
      (let [result (run path "web")]
        (is (pos? (:exit result)))
        (is (str/includes? (:err result) "npm ci"))
        (is (not (fs/exists? (fs/path app "node_modules/.bin/tsx")))))
      (testing "an older tracked branch can lack the managed Web launcher"
        (fs/delete (fs/path app "scripts/web.sh"))
        (is (not (str/includes? (:out (run path "--help")) "qi-agent web")))
        (let [result (run path "web")]
          (is (pos? (:exit result)))
          (is (str/includes? (:err result) "bb web"))))
      (finally (fs/delete-tree root)))))

(deftest reinstall-repairs-only-managed-checkouts
  (let [root (.toFile (java.nio.file.Files/createTempDirectory
                       "qi-agent-git-update-"
                       (make-array java.nio.file.attribute.FileAttribute 0)))
        origin (io/file root "origin.git")
        source (io/file root "source")
        data (io/file root "home")
        installed (io/file data "app")
        bin (io/file root "bin")
        install-options {:source-root (str source)
                         :repository (str "file://" origin)
                         :branch "main"
                         :install-dir (str installed)
                         :data-dir (str data)
                         :bin-dir (str bin)
                         :build-fn fake-release-build!
                         :validate-fn (constantly true)}]
    (try
      (.mkdirs source)
      (git-test! root "init" "--bare" (str origin))
      (git-test! source "init" "--initial-branch=main")
      (git-test! source "config" "user.name" "qì Agent Test")
      (git-test! source "config" "user.email" "test@qi-agent.invalid")
      (doseq [[path value]
              [[".gitignore" "target/\n"]
               ["bb.edn" "{:paths [\"src\" \"plugins\"]}\n"]
               ["agent.edn" "{:profile :default-v1}\n"]
               ["src/qi/install.clj" "(ns qi.install)\n"]
               ["src/qi/version.clj" "(def version 1)\n"]
               ["plugins/.keep" ""]
               ["presets/.keep" ""]
               ["apps/tui-rs/Cargo.toml" "[package]\nname='fixture'\nversion='0.1.0'\n"]]]
        (write-test-file! source path value))
      (git-test! source "add" ".")
      (git-test! source "commit" "-m" "initial")
      (git-test! source "remote" "add" "origin" (str origin))
      (git-test! source "push" "-u" "origin" "main")

      (install/install! install-options)
      (spit (io/file data "agent.edn") "{:profile :personal}\n")
      (testing "rerunning install follows the installed branch and repairs an unusable binary"
        (git-test! source "branch" "custom")
        (git-test! source "push" "origin" "custom")
        (git-test! installed "switch" "-c" "custom")
        (let [binary (io/file installed "apps/tui-rs/target/release/qi-agent")]
          (.setExecutable binary false false)
          (install/install! (dissoc install-options :branch))
          (is (.canExecute binary))
          (is (= "custom" (git-test! installed "branch" "--show-current")))
          (is (= "{:profile :personal}\n" (slurp (io/file data "agent.edn"))))))
      (testing "a normal Git checkout is never treated as a managed install"
        (git-test! installed "config" "--unset" "qi-agent.managed")
        (is (thrown-with-msg? clojure.lang.ExceptionInfo #"not managed"
                              (install/install! install-options)))
        (git-test! installed "config" "qi-agent.managed" "true"))
      (finally (fs/delete-tree root)))))
