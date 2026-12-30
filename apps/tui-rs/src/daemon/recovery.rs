//! Startup and on-demand recovery share a per-root attempt. Only the claimant
//! starts a proxy. A foreground caller can claim a queued attempt immediately.
use super::*;
use std::sync::{OnceLock, Weak};

const BACKGROUND_STARTS: usize = 3;

type Attempt = OnceLock<Result<Arc<WorkerConnection>, String>>;

#[derive(Debug, Default)]
pub(super) struct Root {
    // Also fences explicit stop, archive and idle retirement. Never wait for
    // this lock with residency, the registries or a worker lifecycle held.
    pub(super) transition: Mutex<()>,
    attempt: Mutex<Weak<Attempt>>,
}

impl Root {
    fn attempt(&self) -> Arc<Attempt> {
        let mut slot = self.attempt.lock().expect("root attempt mutex poisoned");
        // A completed attempt may still have a queued background reference.
        // Fresh callers must recheck status after retirement or another crash.
        if let Some(current) = slot.upgrade()
            && current.get().is_none()
        {
            return current;
        }
        let next = Arc::new(Attempt::new());
        *slot = Arc::downgrade(&next);
        next
    }
}

#[derive(Default)]
pub(super) struct Recovery {
    // Only hello may bypass pending archive reconciliation and live capacity accounting.
    pub(super) prepared: OnceLock<()>,
    batch: Mutex<()>,
    settled: AtomicBool,
    // Includes live proxies awaiting adoption and starts not yet published.
    slots: Mutex<HashSet<String>>,
}

impl Recovery {
    pub(super) fn reconciling(&self) -> bool {
        !self.settled.load(Ordering::SeqCst)
    }

    pub(super) fn full(&self, except: Option<&str>) -> bool {
        let slots = self.slots.lock().expect("worker quota mutex poisoned");
        slots.len() >= configured_max_workers() && !except.is_some_and(|id| slots.contains(id))
    }

    pub(super) fn reserve(&self, id: &str) {
        self.slots
            .lock()
            .expect("worker quota mutex poisoned")
            .insert(id.to_owned());
    }

    pub(super) fn release(&self, id: &str) {
        self.slots
            .lock()
            .expect("worker quota mutex poisoned")
            .remove(id);
    }
}

impl Runtime {
    pub(super) fn start_recovery(self: &Arc<Self>) -> thread::JoinHandle<()> {
        let runtime = Arc::clone(self);
        thread::spawn(move || {
            runtime.recover_session_archives();
            runtime.recover_workers(true);
            runtime.recovery.settled.store(true, Ordering::SeqCst);
            // Keep scheduled work behind reconciliation of interrupted tasks.
            if !runtime.shutdown.load(Ordering::SeqCst) {
                spawn_scheduler(Arc::clone(&runtime));
                spawn_idle_sweeper(runtime);
            }
        })
    }

    pub(super) fn recover_workers(&self, startup: bool) {
        // Concurrent daemon.update requests cannot multiply background pools.
        let _batch = self
            .recovery
            .batch
            .lock()
            .expect("recovery batch mutex poisoned");
        let roots: Vec<_> = self
            .agents
            .lock()
            .expect("agents mutex poisoned")
            .values()
            .filter(|a| !matches!(a.status.as_str(), "stopped" | "inactive"))
            .cloned()
            .collect();
        let mut jobs = VecDeque::new();
        for root in roots {
            if self.live_worker(&root.worker_id).is_some() {
                continue;
            }
            let job = (root.agent_id, root.recovery.attempt());
            let live = read_descriptor(&self.paths.worker_descriptor(&root.worker_id))
                .is_ok_and(|descriptor| process_alive(descriptor.pid));
            if live {
                // Existing writers count even when this daemon has a lower
                // quota or authentication is slow. Never evict to adopt one.
                if startup {
                    self.recovery.reserve(&root.worker_id);
                }
                jobs.push_front(job);
            } else {
                jobs.push_back(job);
            }
        }
        if startup {
            self.recovery
                .prepared
                .set(())
                .expect("duplicate daemon startup");
        }
        let count = jobs.len().min(BACKGROUND_STARTS);
        let jobs = Mutex::new(jobs);
        thread::scope(|scope| {
            for _ in 0..count {
                scope.spawn(|| {
                    while !self.shutdown.load(Ordering::SeqCst) {
                        let Some((id, attempt)) = jobs
                            .lock()
                            .expect("recovery jobs mutex poisoned")
                            .pop_front()
                        else {
                            break;
                        };
                        if let Err(error) = self.recover_root(&id, &attempt, true) {
                            eprintln!("worker recovery failed for {id}: {error:#}");
                        }
                    }
                });
            }
        });
    }

    pub(super) fn live_worker(&self, id: &str) -> Option<Arc<WorkerConnection>> {
        self.workers
            .lock()
            .expect("workers mutex poisoned")
            .get(id)
            .filter(|w| w.alive.load(Ordering::SeqCst))
            .cloned()
    }

    pub(super) fn hydrate_root(&self, id: &str) -> Result<Arc<WorkerConnection>> {
        let attempt = self
            .agents
            .lock()
            .expect("agents mutex poisoned")
            .get(id)
            .with_context(|| format!("agent was not found: {id}"))?
            .recovery
            .attempt();
        self.recover_root(id, &attempt, false)
    }

    fn recover_root(
        &self,
        id: &str,
        attempt: &Attempt,
        background: bool,
    ) -> Result<Arc<WorkerConnection>> {
        attempt
            .get_or_init(|| {
                self.start_root(id, background)
                    .map_err(|error| format!("{error:#}"))
            })
            .clone()
            .map_err(anyhow::Error::msg)
    }

    fn start_root(&self, agent_id: &str, background: bool) -> Result<Arc<WorkerConnection>> {
        let root = self
            .agents
            .lock()
            .expect("agents mutex poisoned")
            .get(agent_id)
            .map(|a| Arc::clone(&a.recovery))
            .context("root disappeared before recovery")?;
        let _transition = root
            .transition
            .lock()
            .expect("root transition mutex poisoned");
        let agent = self
            .agents
            .lock()
            .expect("agents mutex poisoned")
            .get(agent_id)
            .cloned()
            .context("root disappeared during recovery")?;
        if agent.status == "stopped" || (background && agent.status == "inactive") {
            bail!("agent is archived/stopped or no longer scheduled for recovery")
        }
        if let Some(worker) = self.live_worker(&agent.worker_id) {
            return Ok(worker);
        }
        if !background
            && configured_idle_eviction().is_some()
            && self.recovery.full(Some(&agent.worker_id))
        {
            self.sweep_idle_workers_with_threshold(Duration::ZERO, true)?;
        }
        let descriptor_path = self.paths.worker_descriptor(&agent.worker_id);
        let mut descriptor = read_descriptor(&descriptor_path).with_context(|| {
            format!(
                "inactive agent has no resumable worker descriptor: {}",
                descriptor_path.display()
            )
        })?;
        validate_identity(&agent, &descriptor)?;
        let adopting = descriptor.status == "running"
            && process_alive(descriptor.pid)
            && descriptor.socket_path.exists();
        {
            let _admission =
                crate::desktop_owner::process_admission(true, &self.shutdown, &self.residency)?;
            if !adopting && self.recovery.full(Some(&agent.worker_id)) {
                bail!("worker quota reached; no inactive worker could be resumed")
            }
            if self.desktop_owned
                && let Some(previous) = self
                    .workers
                    .lock()
                    .expect("workers mutex poisoned")
                    .get(&agent.worker_id)
            {
                retain_worker_identity(&mut descriptor, &previous.descriptor)?;
            }
            self.recovery.reserve(&agent.worker_id);
        }
        // From here until publication or cleanup only this root is fenced.
        let mut spawned_pid = None;
        let startup = (|| -> Result<_> {
            let connected_descriptor = if adopting {
                descriptor.clone()
            } else {
                if self.desktop_owned {
                    let mut latest = read_descriptor(&descriptor_path)?;
                    validate_identity(&agent, &latest)?;
                    retain_worker_identity(&mut latest, &descriptor)?;
                    descriptor = latest;
                }
                retire_orphaned_worker(&descriptor, self.desktop_owned, &descriptor_path)?;
                self.workers
                    .lock()
                    .expect("workers mutex poisoned")
                    .remove(&agent.worker_id);
                if agent.status != "inactive" {
                    self.database
                        .mark_interrupted_agent_work_uncertain(agent_id)?;
                }
                self.database
                    .release_workspace_lease(&descriptor.workspace_id, &descriptor.root_agent_id)?;
                descriptor.generation = descriptor
                    .generation
                    .checked_add(1)
                    .context("worker generation exhausted")?;
                descriptor.pid = None;
                descriptor.child_pid = None;
                if self.desktop_owned {
                    descriptor.child_process_group = None;
                }
                descriptor.status = "starting".into();
                descriptor.socket_path = self.paths.worker_socket(&agent.worker_id);
                write_descriptor(&descriptor_path, &descriptor)?;
                spawned_pid = Some(spawn_worker_proxy(&descriptor_path)?);
                let connected = wait_for_worker(&descriptor_path, Duration::from_secs(20))?;
                validate_identity(&agent, &connected)?;
                if connected.pid != spawned_pid || connected.generation < descriptor.generation {
                    bail!("worker startup identity changed")
                }
                connected
            };
            let worker = connect_worker(connected_descriptor.clone(), self.database.clone())?;
            self.database
                .upsert_worker(&connected_descriptor, &descriptor_path)?;
            let summary = if adopting {
                worker
                    .call("session.summary", json!({}), Duration::from_millis(750))
                    .ok()
            } else {
                Some(worker.call("session.summary", json!({}), WORKER_RPC_TIMEOUT)?)
            };
            let mut agents = self.agents.lock().expect("agents mutex poisoned");
            let current = agents
                .get_mut(agent_id)
                .context("root disappeared before publication")?;
            let mut updated = current.clone();
            if let Some(summary) = summary {
                apply_session_summary(&mut updated, &summary);
            } else {
                updated.session_id = connected_descriptor.session_id.clone();
                updated.inactive_reason = None;
                updated.status = "idle".into();
            }
            self.database.upsert_agent(&updated)?;
            *current = updated;
            Ok(worker)
        })();
        let worker = match startup {
            Ok(worker) => worker,
            Err(error) => {
                if self.retain_failed_desktop_start(&descriptor_path, spawned_pid) {
                    return Err(error).context("desktop worker hydration UNKNOWN; identity retained and automatic restart blocked");
                }
                if spawned_pid.is_some() {
                    terminate_failed_worker_start(&descriptor_path, false, spawned_pid);
                }
                // A failed connection is not proof that a live proxy exited.
                if !adopting && !process_alive(descriptor.pid) {
                    self.recovery.release(&agent.worker_id);
                }
                return Err(error).context("could not hydrate resident worker");
            }
        };
        self.workers
            .lock()
            .expect("workers mutex poisoned")
            .insert(agent.worker_id.clone(), Arc::clone(&worker));
        eprintln!(
            "{}",
            json!({
                "event": if adopting { "worker_adopted" } else { "worker_idle_hydrated" },
                "worker_id": agent.worker_id, "agent_id": agent_id, "generation": worker.descriptor.generation,
            })
        );
        Ok(worker)
    }
}

pub(super) fn validate_identity(agent: &AgentRecord, descriptor: &WorkerDescriptor) -> Result<()> {
    if descriptor.worker_id != agent.worker_id
        || descriptor.agent_id != agent.agent_id
        || descriptor.root_agent_id != agent.root_agent_id
        || descriptor.workspace_id != agent.workspace_id
        || descriptor.workspace_path != agent.workspace_path
        || descriptor.session_path != agent.session_path
        || descriptor.token.is_empty()
    {
        bail!("worker descriptor does not match agent identity")
    }
    Ok(())
}
