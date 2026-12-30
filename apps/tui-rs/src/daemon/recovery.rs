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
        // Replacing a dead proxy consumes one slot even when a previous
        // daemon admitted more workers than the current quota permits.
        let own = usize::from(except.is_some_and(|id| slots.contains(id)));
        slots.len() - own >= configured_max_workers()
    }

    pub(super) fn occupied(&self) -> usize {
        self.slots
            .lock()
            .expect("worker quota mutex poisoned")
            .len()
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
            .filter(|a| a.status != "stopped")
            .cloned()
            .collect();
        let mut jobs = VecDeque::new();
        for root in roots {
            if matches!(root.status.as_str(), "inactive" | "recovering")
                && !self.reconcile_cold_root(&root)
            {
                continue;
            }
            if root.status == "stopping" {
                if startup {
                    self.recovery.reserve(&root.worker_id);
                }
                jobs.push_front((root.agent_id, None));
                continue;
            }
            if self.live_worker(&root.worker_id).is_some() {
                continue;
            }
            let job = (root.agent_id, Some(root.recovery.attempt()));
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
                        let result = match attempt {
                            Some(attempt) => self.recover_root(&id, &attempt, true).map(drop),
                            None => self.stop_root(&id, StopRequest::Reconcile).map(drop),
                        };
                        if let Err(error) = result {
                            eprintln!("worker recovery failed for {id}: {error:#}");
                        }
                    }
                });
            }
        });
    }

    // The transition lock fences this root. Preserve any controller changes
    // made while starting, and commit the intent before spawning a writer.
    fn set_cold_status(&self, id: &str, status: &str) -> Result<()> {
        let mut agents = self.agents.lock().expect("agents mutex poisoned");
        let current = agents.get_mut(id).context("cold root disappeared")?;
        let mut next = current.clone();
        next.status = status.into();
        if status == "inactive" {
            self.database
                .set_worker_status(&next.worker_id, "inactive")?;
        }
        self.database.upsert_agent(&next)?;
        *current = next;
        Ok(())
    }

    // Older daemons could leave a live writer behind an inactive row. An
    // interrupted cold attach may be adopted but must never trigger a start.
    // Return true only to schedule authentication of an existing proxy.
    fn reconcile_cold_root(&self, root: &AgentRecord) -> bool {
        let Ok(_transition) = root.recovery.transition.try_lock() else {
            // A current attach/retirement accounts for its own slot.
            return false;
        };
        if !self
            .agents
            .lock()
            .expect("agents mutex poisoned")
            .get(&root.agent_id)
            .is_some_and(|a| a.status == root.status)
        {
            return false;
        }
        let descriptor =
            read_descriptor(&self.paths.worker_descriptor(&root.worker_id)).and_then(|d| {
                validate_identity(root, &d)?;
                Ok(d)
            });
        let absent = descriptor
            .as_ref()
            .ok()
            .and_then(|d| cold_writer_guard(d).ok());
        if absent.is_some() && root.status == "inactive" {
            return false;
        }
        let _admission = self
            .residency
            .lock()
            .expect("runtime residency mutex poisoned");
        self.recovery.reserve(&root.worker_id);
        if absent.is_some() {
            match self.set_cold_status(&root.agent_id, "inactive") {
                Ok(()) => self.recovery.release(&root.worker_id),
                Err(error) => {
                    eprintln!("cold retirement deferred for {}: {error:#}", root.agent_id)
                }
            }
            return false;
        }
        if root.status == "inactive"
            && let Err(error) = self.set_cold_status(&root.agent_id, "recovering")
        {
            // The durable evidence still conflicts. Keep discovery conservative
            // even if SQLite cannot record the repair on this pass.
            if let Some(agent) = self
                .agents
                .lock()
                .expect("agents mutex poisoned")
                .get_mut(&root.agent_id)
            {
                agent.status = "recovering".into();
            }
            eprintln!(
                "cold writer reconciliation deferred for {}: {error:#}",
                root.agent_id
            );
            return false;
        }
        descriptor.is_ok_and(|d| adoptable(&d))
    }

    // A disconnected transport does not prove death. Reclaim capacity
    // only once the recorded process tree and writer lock are both gone.
    // Workspace leases are reconciled separately by recovery or stop.
    pub(super) fn reclaim_dead_slots(&self) {
        if !self.recovery.full(None) {
            return;
        }
        let disconnected: Vec<_> = self
            .workers
            .lock()
            .expect("workers mutex poisoned")
            .values()
            .filter(|worker| !worker.alive.load(Ordering::SeqCst))
            .cloned()
            .collect();
        for worker in disconnected {
            let id = &worker.descriptor.worker_id;
            let Some(agent) = self
                .agents
                .lock()
                .expect("agents mutex poisoned")
                .get(&worker.descriptor.root_agent_id)
                .cloned()
            else {
                continue;
            };
            let Ok(_transition) = agent.recovery.transition.try_lock() else {
                continue;
            };
            if self.stopping(&agent.agent_id) || agent.worker_id != *id {
                continue;
            }
            let Ok(descriptor) = read_descriptor(&self.paths.worker_descriptor(id)) else {
                continue;
            };
            if validate_identity(&agent, &descriptor).is_err()
                || descriptor.pid != worker.descriptor.pid
                || !tree_absent(&descriptor).unwrap_or(false)
            {
                continue;
            }
            let Ok(_guard) = writer_guard(&agent.session_path) else {
                continue;
            };
            let mut workers = self.workers.lock().expect("workers mutex poisoned");
            if workers
                .get(id)
                .is_some_and(|registered| Arc::ptr_eq(registered, &worker))
            {
                workers.remove(id);
                self.recovery.release(id);
            }
        }
    }

    // Only the launching daemon knows whether fork succeeded. If it dies
    // before the proxy reports a PID, a later daemon must retain the slot.
    fn rollback_cold_start(
        &self,
        agent: &AgentRecord,
        path: &Path,
        spawned: Option<u32>,
    ) -> Result<()> {
        let mut descriptor = read_descriptor(path)?;
        validate_identity(agent, &descriptor)?;
        if let Some(pid) = spawned {
            if descriptor.pid.is_some_and(|known| known != pid) {
                bail!("cold worker startup identity changed")
            }
            descriptor.pid = Some(pid);
            terminate_worker_groups(&descriptor);
        }
        if !tree_absent(&descriptor)? {
            bail!("cold worker process tree is still present")
        }
        let _guard = writer_guard(&agent.session_path)?;
        let _ = fs::remove_file(self.paths.worker_socket(&agent.worker_id));
        descriptor.status = "stopped".into();
        descriptor.pid = None;
        descriptor.child_pid = None;
        descriptor.child_process_group = None;
        descriptor.owned_helpers.clear();
        write_descriptor(path, &descriptor)?;
        self.set_cold_status(&agent.agent_id, "inactive")?;
        self.recovery.release(&agent.worker_id);
        Ok(())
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
        self.reclaim_dead_slots();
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
        agent.ensure_resumable()?;
        if background && agent.status == "inactive" {
            bail!("agent is no longer scheduled for recovery")
        }
        if let Some(worker) = self.live_worker(&agent.worker_id) {
            return Ok(worker);
        }
        let descriptor_path = self.paths.worker_descriptor(&agent.worker_id);
        let mut descriptor = read_descriptor(&descriptor_path).with_context(|| {
            format!(
                "inactive agent has no resumable worker descriptor: {}",
                descriptor_path.display()
            )
        })?;
        validate_identity(&agent, &descriptor)?;
        let adopting = adoptable(&descriptor);
        let cold = agent.status == "inactive";
        if agent.status == "recovering" && !adopting {
            bail!("cold worker identity is pending reconciliation")
        }
        if !adopting
            && !background
            && configured_idle_eviction().is_some()
            && self.recovery.full(Some(&agent.worker_id))
        {
            self.sweep_idle_workers_with_threshold(Duration::ZERO, true)?;
        }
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
            if cold {
                self.set_cold_status(agent_id, "recovering")?;
            }
            self.recovery.reserve(&agent.worker_id);
        }
        // From here until publication or cleanup only this root is fenced.
        let mut retired = false;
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
                if cold {
                    // Conflicting evidence is a reservation, never permission
                    // to signal a stale PID or to launch a second writer.
                    cold_writer_guard(&descriptor)?;
                } else {
                    retire_orphaned_worker(&descriptor, self.desktop_owned, &descriptor_path)?;
                }
                retired = true;
                self.workers
                    .lock()
                    .expect("workers mutex poisoned")
                    .remove(&agent.worker_id);
                if !cold {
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
                if self.desktop_owned || cold {
                    descriptor.child_process_group = None;
                }
                if cold {
                    descriptor.owned_helpers.clear();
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
                if cold {
                    if retired {
                        self.rollback_cold_start(&agent, &descriptor_path, spawned_pid)
                            .with_context(|| {
                                format!("cold start failed ({error:#}); cleanup unconfirmed")
                            })?;
                    }
                    return Err(error).context("could not hydrate cold worker");
                }
                if spawned_pid.is_some() {
                    terminate_failed_worker_start(&descriptor_path, false, spawned_pid);
                }
                // A failed connection is not proof that a live proxy exited.
                if retired && !process_alive(spawned_pid) {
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

fn cold_writer_guard(descriptor: &WorkerDescriptor) -> Result<Option<fs::File>> {
    if descriptor.status == "starting" && descriptor.pid.is_none() {
        bail!("worker launch has not published its process identity")
    }
    if !tree_absent(descriptor)? {
        bail!("previous cold worker process tree is still present")
    }
    writer_guard(&descriptor.session_path)
}

fn adoptable(descriptor: &WorkerDescriptor) -> bool {
    descriptor.status == "running"
        && process_alive(descriptor.pid)
        && descriptor.socket_path.exists()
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

pub(super) fn tree_absent(descriptor: &WorkerDescriptor) -> Result<bool> {
    for pid in [descriptor.pid, descriptor.child_pid].into_iter().flatten() {
        if crate::desktop_owner::process_presence(pid, false)? {
            return Ok(false);
        }
    }
    for group in [descriptor.pid, descriptor.child_process_group]
        .into_iter()
        .flatten()
    {
        if crate::desktop_owner::process_presence(group, true)? {
            return Ok(false);
        }
    }
    crate::desktop_owner::helpers_absent(&descriptor.owned_helpers)
}

// Hold the lock through final publication. An already cleaned-up session
// may have no lock file; never create or follow one while checking exit.
pub(super) fn writer_guard(path: &Path) -> Result<Option<fs::File>> {
    let mut lock = path.as_os_str().to_owned();
    lock.push(".writer.lock");
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(lock)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !file.metadata()?.is_file() {
        bail!("invalid session writer lock")
    }
    file.try_lock_exclusive()
        .context("session writer is still active")?;
    Ok(Some(file))
}
