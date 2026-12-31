(ns qi.provider-error
  "Provider failures are projected into CLI, JSON, RPC and durable session events.
  Never include upstream response bodies or request headers in those errors.")

(defn close-body! [body]
  (when (instance? java.io.Closeable body)
    (try (.close ^java.io.Closeable body) (catch Throwable _))))

(defn response-failure! [provider error]
  ;; Preserve overflow recovery without projecting arbitrary upstream text.
  (let [message (or (get-in error [:response :error :message])
                    (get-in error [:error :message]) (:message error))
        overflow? (and (string? message)
                       (re-find #"(?i)context length|context window|too many tokens" message))]
    (throw (ex-info "Provider reported a response error. Check the selected model and account access."
                    (cond-> {:provider provider :code :provider_response_error :retryable false}
                      overflow? (assoc :context-overflow true))))))

(defn check-http! [{:keys [status body]} provider]
  (when-not (<= 200 status 299)
    (close-body! body)
    (let [hint (case status
                 (401 403) (if (= provider :chatgpt-subscription)
                             "Check account access and run `codex login` before retrying."
                             "Check the selected provider's credentials and model access before retrying.")
                 (400 404 422) "Check the model ID, API endpoint and protocol before retrying."
                 402 "Check the provider account balance before retrying."
                 429 "Check quota and rate limits before retrying."
                 "Check the provider endpoint and service status before retrying.")]
      (throw (ex-info (str "LLM request failed with HTTP " status ". " hint)
                      (cond-> {:provider provider :status status :http-status status}
                        ;; The Responses adapter has already applied its retry policy.
                        (= provider :openai) (assoc :retryable false)))))))
