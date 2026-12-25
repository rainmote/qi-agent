(require '[qi.resend-test :as fixture] '[qi.kernel :as kernel])
(let [[path boundary] *command-line-args*
      ctx (fixture/boot path true)
      store (kernel/service ctx :session/store)
      params (fixture/seed store "q" :follow-up "exact" "queue/discarded")]
  ((:subscribe! store) (fn [event] (when (= boundary (:type event)) (System/exit 75))))
  ((fixture/rpc ctx) "turn.submit" params))
