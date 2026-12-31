(ns qi.install
  "Git-backed user-local installer for the Babashka and Ratatui application."
  (:require [babashka.fs :as fs]
            [babashka.process :as process]
            [qi.env :as qenv]
            [qi.secure-files :as secure]
            [clojure.java.io :as io]
            [clojure.string :as str])
  (:import [java.nio.file CopyOption Files StandardCopyOption]))

(def ^:private managed-marker "# Managed by qi-agent `bb install`.")
(def ^:private legacy-managed-marker "# Managed by dao `bb install`.")
(def ^:private default-repository "https://github.com/rainmote/qi-agent.git")

(def install-usage
  (str "Install qi-agent as a managed Git checkout.\n\n"
       "  bb install\n"
       "  bb install --install-dir PATH --bin-dir PATH --data-dir PATH\n"
       "  bb install --repository URL --branch NAME\n"
       "  bb install --reset-config   Replace the user profile with the default\n\n"
       "Run qi-agent (terminal) or qi-agent web from your project after installation.\n"
       "Rerunning keeps your profile and follows the installed branch by default.\n\n"
       "Environment overrides:\n"
       "  QI_AGENT_HOME          User data root (default: ~/.qi-agent)\n"
       "  QI_AGENT_INSTALL_DIR   Git application checkout (default: ~/.qi-agent/app)\n"
       "  QI_AGENT_BIN_DIR       Launcher directory (default: ~/.local/bin)\n"
       "  QI_AGENT_REPOSITORY    Git repository (default: official GitHub repository)\n"
       "  QI_AGENT_UPDATE_BRANCH Git branch (new install: main)\n"))

(def update-usage
  (str "Update an installed qi-agent Git checkout.\n\n"
       "  bb update\n"
       "  bb update --check\n"
       "  bb update --launcher-only   Refresh qi-agent and dao locally after a legacy upgrade\n"
       "  bb update --branch NAME\n\n"
       "The installed launcher exposes the same operation as `qi-agent upgrade`.\n"))

(defn- option-value [argument remaining]
  (or (second remaining)
      (throw (ex-info (str argument " requires a value") {:argument argument}))))

(defn- parse-args [args update?]
  (loop [remaining args
         options {}]
    (if-let [argument (first remaining)]
      (case argument
        "--install-dir"
        (recur (nnext remaining)
               (assoc options :install-dir (option-value argument remaining)))

        "--bin-dir"
        (recur (nnext remaining)
               (assoc options :bin-dir (option-value argument remaining)))

        "--data-dir"
        (recur (nnext remaining)
               (assoc options :data-dir (option-value argument remaining)))

        "--repository"
        (recur (nnext remaining)
               (assoc options :repository (option-value argument remaining)))

        "--branch"
        (recur (nnext remaining)
               (assoc options :branch (option-value argument remaining)))

        "--reset-config"
        (recur (next remaining) (assoc options :reset-config true))

        "--launcher-only"
        (if update?
          (recur (next remaining) (assoc options :launcher-only true))
          (throw (ex-info "Use `qi-agent upgrade --launcher-only` after upgrading" {})))

        "--check"
        (if update?
          (recur (next remaining) (assoc options :check true))
          (throw (ex-info "--check is only valid for updates" {})))

        "--help" (assoc options :help true)
        "-h" (assoc options :help true)
        (throw (ex-info (str "Unknown " (if update? "update" "install")
                             " argument: " argument)
                        {})))
      options)))

;; Native bb can report the OS account's home even when the invoking shell
;; has a different HOME. Keep the install, bin and explicit ~/ paths together.
(defn- user-home []
  (let [home (System/getenv "HOME")]
    (if (str/blank? home) (System/getProperty "user.home") home)))

(defn- absolute-path [path]
  (let [s (str path)]
    (-> (cond
          (= s "~") (user-home)
          (str/starts-with? s "~/") (fs/path (user-home) (subs s 2))
          :else path)
        fs/absolutize fs/normalize str)))

(defn- default-data-dir []
  (or (qenv/get "QI_AGENT_HOME") (fs/path (user-home) ".qi-agent")))

(defn- default-install-dir [data-dir]
  (absolute-path
   (or (qenv/get "QI_AGENT_INSTALL_DIR" "DAO_INSTALL_DIR")
       (fs/path data-dir "app"))))

(defn- default-bin-dir []
  (absolute-path
   (or (qenv/get "QI_AGENT_BIN_DIR" "DAO_BIN_DIR")
       (fs/path (user-home) ".local" "bin"))))

(defn- default-branch []
  (or (qenv/get "QI_AGENT_UPDATE_BRANCH") "main"))

(defn- configured-repository []
  (or (qenv/get "QI_AGENT_REPOSITORY") default-repository))

(defn- require-source-root! [root]
  (doseq [path ["bb.edn" "agent.edn" "src" "plugins" "presets"
                "apps/tui-rs/Cargo.toml"]]
    (when-not (fs/exists? (fs/path root path))
      (throw (ex-info (str "Run bb install from the qi-agent repository root; missing "
                           path)
                      {:root root :missing path}))))
  root)

(defn- shell-quote [value]
  (str "'" (str/replace (str value) "'" "'\"'\"'") "'"))

(defn launcher-script
  "Create a launcher without changing cwd, so tools target the caller's repo."
  [install-dir data-dir bin-dir]
  (let [standard-data-dir
        (absolute-path (fs/path (System/getProperty "user.home") ".qi-agent"))]
    (str "#!/bin/sh\n"
         managed-marker "\n"
         "set -eu\n"
         "INSTALL_DIR=" (shell-quote install-dir) "\n"
         "QI_AGENT_HOME=" (shell-quote data-dir) "\n"
         "BIN_DIR=" (shell-quote bin-dir) "\n"
         ;; Avoid making the default path look like a user-supplied override to
         ;; legacy data discovery. A genuinely custom home must be inherited by
         ;; the daemon and its Babashka workers.
         (when (not= (absolute-path data-dir) standard-data-dir)
           "export QI_AGENT_HOME\n")
         "case ${1:-} in\n"
         "  help|-h|--help)\n"
         "    if [ -f \"$INSTALL_DIR/scripts/web.sh\" ]; then\n"
         "      echo '  qi-agent web                  start the local Web UI in this workspace'\n"
         "    fi\n"
         "    echo '  qi-agent upgrade [--check]    update the managed install or check for updates'\n"
         "    echo ;;\n"
         "  status|doctor|shutdown|daemon|stop|backup|service|agents) ;;\n"
         "  *) command -v bb >/dev/null 2>&1 || {\n"
         "       echo 'Install Babashka 1.13+ from https://babashka.org/ and put bb on PATH.' >&2\n"
         "       exit 127\n"
         "     } ;;\n"
         "esac\n"
         "if [ \"${1:-}\" = \"upgrade\" ]; then\n"
         "  shift\n"
         "  exec bb --config \"$INSTALL_DIR/bb.edn\" update "
         "--install-dir \"$INSTALL_DIR\" --bin-dir \"$BIN_DIR\" "
         "--data-dir \"$QI_AGENT_HOME\" \"$@\"\n"
         "fi\n"
         "if [ ! -x \"$INSTALL_DIR/apps/tui-rs/target/release/qi-agent\" ]; then\n"
         "  echo 'Missing or non-executable qi-agent binary. Run this launcher with upgrade to rebuild.' >&2\n"
         "  exit 126\n"
         "fi\n"
         "if [ \"${1:-}\" = web ]; then\n"
         "  if [ ! -f \"$INSTALL_DIR/scripts/web.sh\" ]; then\n"
         "    echo 'This installed revision lacks the Web launcher. Run bb web from a source checkout.' >&2\n"
         "    exit 1\n"
         "  fi\n"
         "  shift\n"
         "  exec /bin/sh \"$INSTALL_DIR/scripts/web.sh\" --installed \"$@\"\n"
         "fi\n"
         "exec \"$INSTALL_DIR/apps/tui-rs/target/release/qi-agent\" "
         "--repository-root \"$INSTALL_DIR\" "
         "--config \"$QI_AGENT_HOME/agent.edn\" \"$@\"\n")))

(defn path-entry?
  "Return true when a normalized directory is already present in PATH."
  [path-value directory]
  (let [target (absolute-path directory)]
    (boolean
     (some #(= target (absolute-path %))
           (remove str/blank?
                   (str/split (or path-value "")
                              (re-pattern
                               (java.util.regex.Pattern/quote
                                java.io.File/pathSeparator))))))))

(defn- managed-launcher? [path]
  (and (fs/regular-file? path)
       (let [source (slurp (str path))]
         (or (str/includes? source managed-marker)
             (str/includes? source legacy-managed-marker)))))

(defn- assert-launcher-safe! [launcher]
  (when (and (fs/exists? launcher)
             (not (managed-launcher? launcher)))
    (throw (ex-info (str "Refusing to replace unmanaged executable: " launcher)
                    {:launcher (str launcher)}))))

(defn- git-output [directory & arguments]
  (-> (apply process/shell
             {:dir (str directory) :out :string :err :string}
             "git" arguments)
      :out
      str/trim))

(defn- command-result [directory command]
  @(process/process command
                    {:dir (str directory) :out :string :err :string}))

(defn- validate-branch! [branch]
  (let [result (command-result "." ["git" "check-ref-format" "--branch" branch])]
    (when-not (zero? (:exit result))
      (throw (ex-info (str "Invalid Git branch: " branch)
                      {:branch branch :stderr (str/trim (:err result))}))))
  branch)

(defn- assert-safe-layout! [source-root install-dir data-dir]
  (let [source-path (fs/path source-root)
        install-path (fs/path install-dir)
        data-path (fs/path data-dir)]
    (when (= install-path (.getRoot install-path))
      (throw (ex-info "Install directory cannot be the filesystem root"
                      {:install-dir install-dir})))
    (when (= data-path (.getRoot data-path))
      (throw (ex-info "User data directory cannot be the filesystem root"
                      {:data-dir data-dir})))
    (when (and (not= source-path install-path)
               (or (.startsWith install-path source-path)
                   (.startsWith source-path install-path)))
      (throw (ex-info "Install directory and source repository must not overlap"
                      {:source source-root :install-dir install-dir})))
    (when (.startsWith data-path install-path)
      (throw (ex-info "User data directory must not be inside the Git checkout"
                      {:data-dir data-dir :install-dir install-dir}))))
  true)

(defn- copy-private-file-atomically! [source target]
  (let [target (.toPath (.getAbsoluteFile (io/file (str target))))
        parent (.getParent target)]
    (secure/protect-directory! parent)
    (when (Files/isSymbolicLink target)
      (throw (ex-info "Refusing to replace a symbolic-link user profile"
                      {:path (str target)})))
    (let [temporary (Files/createTempFile
                     parent ".qi-agent-profile-" ".edn"
                     (make-array java.nio.file.attribute.FileAttribute 0))]
      (try
        (Files/copy (.toPath (.getAbsoluteFile (io/file (str source))))
                    temporary
                    (into-array CopyOption [StandardCopyOption/REPLACE_EXISTING]))
        (secure/protect-file! temporary)
        (try
          (Files/move temporary target
                      (into-array CopyOption
                                  [StandardCopyOption/ATOMIC_MOVE
                                   StandardCopyOption/REPLACE_EXISTING]))
          (catch Throwable error
            (if (Files/exists temporary
                              (make-array java.nio.file.LinkOption 0))
              (Files/move temporary target
                          (into-array CopyOption
                                      [StandardCopyOption/REPLACE_EXISTING]))
              (throw error))))
        (finally
          (Files/deleteIfExists temporary))))
    (secure/protect-file! target)
    (str target)))

(defn- ensure-user-profile!
  "Create the external user profile once, or migrate the legacy in-app profile."
  [data-dir install-path template-path reset-config]
  (let [profile (fs/path data-dir "agent.edn")
        legacy (fs/path install-path "agent.edn")]
    (secure/protect-directory! data-dir)
    (cond
      reset-config
      (do (copy-private-file-atomically! template-path profile) :reset)

      (fs/exists? profile)
      (do (secure/protect-file! profile) :preserved)

      (fs/regular-file? legacy)
      (do (copy-private-file-atomically! legacy profile) :migrated)

      :else
      (do (copy-private-file-atomically! template-path profile) :created))))

(defn- prune-build-stage! [stage]
  (let [target (fs/path stage "apps/tui-rs/target")
        release (fs/path target "release")
        binary (fs/path release "qi-agent")
        retained (fs/path stage (str ".qi-agent-release-" (random-uuid)))]
    (when-not (fs/regular-file? binary)
      (throw (ex-info "Release build did not produce the qi-agent executable"
                      {:binary (str binary)})))
    (fs/move binary retained)
    (fs/delete-tree target)
    (fs/create-dirs release)
    (fs/move retained binary)
    binary))

(defn- require-tool! [tool minimum url]
  (let [result (when (fs/which tool) (command-result "." [tool "--version"]))
        version (when (= 0 (:exit result))
                  (re-find #"\d+\.\d+" (:out result)))
        parts #(mapv parse-long (str/split % #"\."))]
    (when (or (nil? version) (neg? (compare (parts version) (parts minimum))))
      (throw (ex-info (str "Install " tool " " minimum "+ from " url
                           " and check `" tool " --version` on PATH.")
                      {:command tool :version version})))))

(defn- require-rust! []
  (doseq [tool ["cargo" "rustc"]]
    (require-tool! tool "1.89" "https://rustup.rs/")))

(defn- build-release! [root]
  (println "Building the Rust daemon and terminal UI...")
  ;; Both the launcher and Web Host look here. Never prune a shared target dir.
  (process/shell {:dir (str root)}
                 "cargo" "build" "--release" "--locked" "--bins"
                 "--target-dir" "apps/tui-rs/target"
                 "--manifest-path" "apps/tui-rs/Cargo.toml"))

(defn tui-build []
  (try
    (require-rust!)
    (build-release! ".")
    (catch Exception error
      (binding [*out* *err*] (println "Build failed:" (ex-message error)))
      (System/exit 1))))

(defn- build-stage! [stage]
  (build-release! stage)
  (prune-build-stage! stage))

(defn- validate-stage! [stage]
  (process/shell {:dir (str stage) :out :string}
                 "apps/tui-rs/target/release/qi-agent" "--help")
  (process/shell
   {:dir (str stage) :out :string :err :string}
   "bb" "-cp" (str "src" java.io.File/pathSeparator "plugins")
   "-e" "(require 'qi.cli)"))

(defn- activate-stage! [stage install-dir]
  (let [install-path (fs/path install-dir)
        parent (.getParent install-path)
        backup (fs/path parent (str ".qi-agent-backup-" (random-uuid)))]
    (when (fs/exists? install-path)
      (fs/move install-path backup {:atomic-move true}))
    (try
      (fs/move stage install-path {:atomic-move true})
      (catch Throwable error
        (when (and (fs/exists? backup) (not (fs/exists? install-path)))
          (fs/move backup install-path {:atomic-move true}))
        (throw error)))
    ;; Cleanup is not part of activation. If it fails, the new application is
    ;; already active and reporting the whole update as failed would be false.
    (when (fs/exists? backup)
      (try
        (fs/delete-tree backup)
        (catch Throwable error
          (binding [*out* *err*]
            (println "Warning: qì agent updated, but the old application backup"
                     "could not be removed:" (str backup))
            (println "  cleanup error:" (or (ex-message error) (str error)))))))))

(defn- install-launcher! [launcher install-dir data-dir bin-dir]
  (let [temporary (fs/path (.getParent (fs/path launcher))
                           (str ".qi-agent-launcher-" (random-uuid)))]
    (spit (str temporary) (launcher-script install-dir data-dir bin-dir))
    (when-not (.setExecutable (io/file (str temporary)) true false)
      (throw (ex-info "Could not mark qì agent launcher executable"
                      {:launcher (str temporary)})))
    (fs/move temporary launcher {:replace-existing true :atomic-move true})))

(defn- legacy-managed-install? [install-path]
  (and (not (fs/exists? (fs/path install-path ".git")))
       (every? #(fs/exists? (fs/path install-path %))
               ["bb.edn" "agent.edn" "src/qi/install.clj"
                "apps/tui-rs/target/release/qi-agent"])))

(defn- managed-checkout? [install-path]
  (let [{:keys [exit out]} (command-result install-path
                                          ["git" "config" "--local" "--bool" "--get"
                                           "qi-agent.managed"])]
    (and (zero? exit) (= "true" (str/trim out)))))

(defn- require-commands! []
  (require-tool! "git" "2.30" "https://git-scm.com/")
  (require-tool! "bb" "1.13" "https://babashka.org/"))

(defn- create-stage! [install-path options]
  ;; Checking for updates and refreshing a launcher don't require a compiler.
  (when-not (:build-fn options) (require-rust!))
  (fs/create-temp-dir {:dir (fs/create-dirs (.getParent (fs/path install-path)))
                       :prefix ".qi-agent-install-"}))

(defn- clone-repository! [repository branch stage]
  (process/shell {:dir (str (.getParent (fs/path stage)))}
                 "git" "clone" "--quiet" "--depth" "1" "--single-branch"
                 "--branch" branch "--" repository (str stage))
  (process/shell {:dir (str stage)} "git" "config" "qi-agent.managed" "true")
  stage)

(defn- checkout-update-stage! [install-path repository branch target stage]
  (process/shell {:dir (str (.getParent (fs/path stage)))}
                 "git" "clone" "--quiet" "--no-hardlinks" "--no-checkout"
                 "--" install-path (str stage))
  (process/shell {:dir (str stage)} "git" "remote" "set-url" "origin" repository)
  (process/shell {:dir (str stage)} "git" "fetch" "--quiet" "origin" branch)
  (process/shell {:dir (str stage)} "git" "checkout" "--quiet" "-B" branch target)
  (process/shell {:dir (str stage)} "git" "branch" "--set-upstream-to"
                 (str "origin/" branch) branch)
  (process/shell {:dir (str stage)} "git" "config" "qi-agent.managed" "true")
  stage)

(defn- resolved-layout [{:keys [install-dir bin-dir data-dir]}]
  (let [data-dir (absolute-path (or data-dir (default-data-dir)))]
    {:data-dir data-dir
     :install-dir (absolute-path (or install-dir (default-install-dir data-dir)))
     :bin-dir (absolute-path (or bin-dir (default-bin-dir)))}))

(declare update!)

(defn install!
  [{:keys [source-root repository branch reset-config build-fn validate-fn]
    :or {source-root (System/getProperty "user.dir")}
    :as options}]
  (let [source-root (require-source-root! (absolute-path source-root))
        {:keys [data-dir install-dir bin-dir]} (resolved-layout options)
        clone-repository (or repository (configured-repository))
        build-fn (or build-fn build-stage!)
        validate-fn (or validate-fn validate-stage!)
        launcher (fs/path bin-dir "qi-agent")
        legacy-launcher (fs/path bin-dir "dao")
        install-path (fs/path install-dir)]
    (assert-safe-layout! source-root install-dir data-dir)
    (if (fs/directory? (fs/path install-path ".git"))
      ;; A rerun without --branch must follow the installed branch, just like upgrade.
      (update! options)
      (do
        (require-commands!)
        (doseq [path [launcher legacy-launcher]]
          (assert-launcher-safe! path))
        (when (and (fs/exists? install-path)
                   (not (legacy-managed-install? install-path)))
          (throw (ex-info "Install directory exists and is not managed by qi-agent"
                          {:install-dir install-dir})))
        (let [branch (validate-branch! (or branch (default-branch)))
              stage (create-stage! install-path options)]
          (try
            (fs/create-dirs bin-dir)
            (clone-repository! clone-repository branch stage)
            (build-fn stage)
            (validate-fn stage)
            (let [profile-action
                  (ensure-user-profile! data-dir install-path
                                        (fs/path stage "agent.edn") reset-config)]
              (activate-stage! stage install-dir)
              (install-launcher! launcher install-dir data-dir bin-dir)
              (install-launcher! legacy-launcher install-dir data-dir bin-dir)
              (println)
              (println "Installed qì agent from Git:")
              (println "  application:" install-dir)
              (println "  data:       " data-dir)
              (println "  profile:    " (str (fs/path data-dir "agent.edn"))
                       (str "(" (name profile-action) ")"))
              (println "  branch:     " branch)
              (println "  command:    " (str launcher))
              (println "  alias:      " (str legacy-launcher)))
            (finally
              (when (fs/exists? stage) (fs/delete-tree stage)))))))
    (println "Open the terminal UI from your project directory:")
    (println "  " (shell-quote launcher))
    (when (fs/regular-file? (fs/path install-dir "scripts/web.sh"))
      (println "Or start the Web UI with Node.js 22.12+ and npm:")
      (println "  " (shell-quote launcher) "web"))
    (when-not (path-entry? (System/getenv "PATH") bin-dir)
      (println "To use the short command in this shell:")
      (println (str "    export PATH=" (shell-quote bin-dir) ":\"$PATH\"")))
    {:install-dir install-dir
     :data-dir data-dir
     :launcher (str launcher)
     :legacy-launcher (str legacy-launcher)}))

(defn- checked-update-layout [options]
  (let [{:keys [data-dir install-dir bin-dir] :as layout} (resolved-layout options)
        install-path (fs/path install-dir)
        launcher (fs/path bin-dir "qi-agent")
        legacy-launcher (fs/path bin-dir "dao")]
    (assert-safe-layout! install-dir install-dir data-dir)
    (require-commands!)
    (when-not (fs/directory? (fs/path install-path ".git"))
      (throw (ex-info "Installed application is not a Git checkout; run `bb install` once to migrate"
                      {:install-dir install-dir})))
    (when-not (managed-checkout? install-path)
      (throw (ex-info "Install directory is not managed by qi-agent. Choose another --install-dir."
                      {:install-dir install-dir})))
    (doseq [path [launcher legacy-launcher]]
      (when (and (:launcher-only options) (fs/sym-link? path))
        (throw (ex-info (str "Refusing to replace a symbolic-link launcher: " path) {})))
      (assert-launcher-safe! path))
    (let [dirty (git-output install-path "status" "--porcelain"
                            "--untracked-files=all")]
      (when-not (str/blank? dirty)
        (throw (ex-info
                "Installed Git checkout has local changes; update refused so they are not lost"
                {:install-dir install-dir :changes (str/split-lines dirty)}))))
    (assoc layout :install-path install-path :launcher launcher :legacy-launcher legacy-launcher)))

(defn- refresh-launchers!
  "The pre-Web launcher still routes upgrade to the installed bb.edn. Repair
  its shell entry points without a second fetch, build or profile migration."
  [{:keys [install-dir bin-dir data-dir launcher legacy-launcher]}]
  (let [binary (fs/path install-dir "apps/tui-rs/target/release/qi-agent")]
    (when-not (and (fs/regular-file? binary) (fs/executable? binary)
                   (fs/regular-file? (fs/path install-dir "scripts/web.sh")))
      (throw (ex-info "Incomplete installation. Run `qi-agent upgrade` to install the application first." {}))))
  (fs/create-dirs bin-dir)
  (doseq [path [launcher legacy-launcher]]
    (install-launcher! path install-dir data-dir bin-dir))
  (println "Refreshed local launchers. Start the Web UI with" (shell-quote launcher) "web")
  {:updated false :launchers-refreshed true})

(defn- update-checkout!
  [{:keys [repository branch reset-config check build-fn validate-fn] :as options}
   {:keys [data-dir install-dir bin-dir install-path launcher legacy-launcher]}]
  (let [build-fn (or build-fn build-stage!)
        validate-fn (or validate-fn validate-stage!)]
    (let [repository (or repository
                         (qenv/get "QI_AGENT_REPOSITORY")
                         (git-output install-path "remote" "get-url" "origin"))
          branch (validate-branch!
                  (or branch
                      (qenv/get "QI_AGENT_UPDATE_BRANCH")
                      (let [value (git-output install-path "branch" "--show-current")]
                        (when-not (str/blank? value) value))
                      (default-branch)))
          current (git-output install-path "rev-parse" "HEAD")]
      (process/shell {:dir (str install-path)}
                     "git" "fetch" "--quiet" repository branch)
      (let [target (git-output install-path "rev-parse" "FETCH_HEAD")
            binary (fs/path install-path "apps/tui-rs/target/release/qi-agent")
            same? (= current target)]
        (when check
          (println (if same? "qì agent is up to date." "A qì agent update is available."))
          (println "  branch: " branch)
          (println "  current:" current)
          (println "  latest: " target))
        (if check
          {:updated false :available (not same?) :current current :target target}
          (if (and same? (fs/regular-file? binary) (fs/executable? binary))
            (let [profile-action
                  (ensure-user-profile! data-dir install-path
                                        (fs/path install-path "agent.edn") reset-config)]
              (fs/create-dirs bin-dir)
              (install-launcher! launcher install-dir data-dir bin-dir)
              (install-launcher! legacy-launcher install-dir data-dir bin-dir)
              (println "qì agent is already up to date:" (subs current 0 12))
              {:updated false :current current :target target
               :profile-action profile-action})
            (let [stage (create-stage! install-path options)]
              (try
                (checkout-update-stage! install-path repository branch target stage)
                (build-fn stage)
                (validate-fn stage)
                (let [profile-action
                      (ensure-user-profile! data-dir install-path
                                            (fs/path stage "agent.edn") reset-config)]
                  (activate-stage! stage install-dir)
                  (fs/create-dirs bin-dir)
                  (install-launcher! launcher install-dir data-dir bin-dir)
                  (install-launcher! legacy-launcher install-dir data-dir bin-dir)
                  (println "Updated qì agent:")
                  (println "  branch: " branch)
                  (println "  previous:" current)
                  (println "  current: " target)
                  (println "  data:    " data-dir "(unchanged)")
                  {:updated true :previous current :current target
                   :profile-action profile-action})
                (finally
                  (when (fs/exists? stage) (fs/delete-tree stage)))))))))))

(defn update! [{:keys [launcher-only check reset-config branch repository] :as options}]
  (when (and launcher-only (or check reset-config branch repository))
    (throw (ex-info "--launcher-only cannot be combined with --check, --reset-config, --branch or --repository" {})))
  (let [layout (checked-update-layout options)]
    (if launcher-only
      (refresh-launchers! layout)
      (update-checkout! options layout))))

(defn- run-entrypoint [args update?]
  (try
    (let [{:keys [help] :as options} (parse-args args update?)]
      (if help
        (println (if update? update-usage install-usage))
        ((if update? update! install!) options)))
    (catch Throwable error
      (binding [*out* *err*]
        (println (str (if update? "Update" "Install") " failed:")
                 (or (ex-message error) (str error))))
      (System/exit 1))))

(defn entrypoint [& args]
  (run-entrypoint args false))

(defn update-entrypoint [& args]
  (run-entrypoint args true))
