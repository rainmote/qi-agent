(ns qi.install-launcher-migration-test
  "Standalone regression for the upgrade handoff from the pre-Web launcher."
  (:require [babashka.fs :as fs]
            [babashka.process :as process]
            [clojure.string :as str]
            [clojure.test :refer [deftest is testing]]))

(defn- executable! [path content]
  (fs/create-dirs (fs/parent path))
  (spit (str path) content)
  (assert (.setExecutable (fs/file path) true false)))

(defn- old-launcher [app data bin]
  ;; The old updater has already exited. Its shell embeds the actual layout and
  ;; forwards only upgrade to the newly installed bb.edn. All else goes to Rust.
  (str "#!/bin/sh\n# Managed by qi-agent `bb install`.\nset -eu\n"
       "INSTALL_DIR='" app "'\nQI_AGENT_HOME='" data "'\nBIN_DIR='" bin "'\n"
       "export QI_AGENT_HOME\n"
       "if [ \"${1:-}\" = upgrade ]; then\n"
       "  shift\n  exec bb --config \"$INSTALL_DIR/bb.edn\" update "
       "--install-dir \"$INSTALL_DIR\" --bin-dir \"$BIN_DIR\" "
       "--data-dir \"$QI_AGENT_HOME\" \"$@\"\nfi\n"
       "exec \"$INSTALL_DIR/apps/tui-rs/target/release/qi-agent\" "
       "--repository-root \"$INSTALL_DIR\" --config \"$QI_AGENT_HOME/agent.edn\" \"$@\"\n"))

(deftest refresh-an-old-launcher-offline-without-updating-the-application
  (let [root (fs/real-path (fs/create-temp-dir {:prefix "qi launcher "}))
        app (fs/create-dirs (fs/path root "managed app"))
        data (fs/create-dirs (fs/path root "personal data"))
        bin (fs/path root "local bin")
        project (fs/create-dirs (fs/path root "client project"))
        profile (fs/path data "agent.edn")
        launcher (fs/path bin "qi-agent")
        alias (fs/path bin "dao")
        binary (fs/path app "apps/tui-rs/target/release/qi-agent")
        legacy (old-launcher app data bin)
        env {"HOME" (str root) "GIT_ALLOW_PROTOCOL" "none"
             "PATH" (str (fs/parent (fs/which "bb")) ":"
                         (fs/parent (fs/which "git")) ":/usr/bin:/bin")}
        git (fn [& args]
              (:out (apply process/shell {:dir (str app) :env env :out :string :err :string}
                           "git" args)))
        run (fn [exe & args]
              @(process/process (into [(str exe)] args)
                                {:dir (str project) :env env :out :string :err :string}))
        refresh #(apply run launcher "upgrade" "--launcher-only" %&)]
    (try
      (doseq [path ["bb.edn" "src/qi/install.clj" "src/qi/env.clj" "src/qi/secure_files.clj"]]
        (fs/create-dirs (fs/parent (fs/path app path)))
        (fs/copy path (fs/path app path)))
      (executable! (fs/path app "scripts/web.sh")
                   "#!/bin/sh\nprintf '%s\\n' \"$PWD\" \"$QI_AGENT_HOME\" \"$@\"\n")
      (executable! binary "#!/bin/sh\necho 'native CLI' >&2\nexit 41\n")
      (git "init" "--quiet")
      (git "config" "qi-agent.managed" "true")
      (git "add" ".")
      (git "-c" "user.name=Test" "-c" "user.email=test@example.invalid" "commit" "-qm" "installed")
      (spit (str profile) "{:personal true}\n")
      (doseq [file [launcher alias]] (executable! file legacy))
      (is (= 41 (:exit (run launcher "web"))))
      (testing "preflight checks both launchers and rejects conflicting operations"
        (doseq [args [["--check"] ["--reset-config"] ["--branch" "other"] ["--repository" "other"]]]
          (is (pos? (:exit (apply refresh args))))
          (is (= legacy (slurp (str launcher)))))
        (executable! alias "#!/bin/sh\nexit 7\n")
        (is (pos? (:exit (refresh))))
        (is (= legacy (slurp (str launcher))))
        (is (= 7 (:exit (run alias))))
        (fs/delete alias)
        (fs/create-sym-link alias launcher)
        (is (pos? (:exit (refresh))))
        (is (fs/sym-link? alias))
        (fs/delete alias)
        (executable! alias legacy)
        (spit (str (fs/path app "local-change")) "keep")
        (is (pos? (:exit (refresh))))
        (is (= legacy (slurp (str launcher))))
        (fs/delete (fs/path app "local-change"))
        (git "config" "qi-agent.managed" "false")
        (is (pos? (:exit (refresh))))
        (is (= legacy (slurp (str launcher))))
        (git "config" "qi-agent.managed" "true"))
      (testing "no remote exists and no profile migration or build is needed"
        (let [head (git "rev-parse" "HEAD")
              result (refresh)]
          (is (zero? (:exit result)) (:err result))
          (is (= head (git "rev-parse" "HEAD")))
          (is (str/blank? (git "status" "--porcelain")))
          (is (= "{:personal true}\n" (slurp (str profile))))
          (doseq [file [launcher alias]]
            (let [web (run file "web" "--port" "3091")]
              (is (zero? (:exit web)) (:err web))
              (is (= [(str project) (str data) "--installed" "--port" "3091"]
                     (str/split-lines (:out web))))))
          (fs/delete profile)
          (is (zero? (:exit (refresh))))
          (is (not (fs/exists? profile)))))
      (finally (fs/delete-tree root)))))
