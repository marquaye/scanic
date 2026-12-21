// Work sharing over wasm threads that share one memory.
//
// The calling thread publishes a job (a closure over [0, n) split into chunks
// of `grain`), bumps GEN and works on chunks itself. Workers spin on GEN
// between jobs (a handoff costs about a microsecond) and fall back to
// atomic.wait when idle.
//
// Jobs alternate between two slots by the parity of their generation. A slot
// holds the job parameters and a claim counter whose high half is the chunk
// count of the job and whose low half is the next chunk index. Chunks are
// claimed with one fetch_add, so the claim and the chunk count it is checked
// against always come from the same job: a worker that arrives late, even
// two jobs late, either gets an index past the end or a real chunk of the
// job now in that slot, which it then runs with that job's parameters (they
// are written before the counter is reset, and stay until every chunk of the
// job is done).
//
// In the single thread builds (no atomics target feature) THREADS stays 1 and
// par() just calls the closure.
use core::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering::*};

/// Calls a job closure of type F, given as a data pointer, with (lo, hi, thread
/// id). Storing the pointer and this monomorphized function avoids relying on
/// the layout of a `&dyn Fn` fat pointer.
type Trampoline = unsafe fn(*const (), usize, usize, usize);

unsafe fn call<F: Fn(usize, usize, usize)>(f: *const (), lo: usize, hi: usize, t: usize) {
    (*(f as *const F))(lo, hi, t)
}

// Each hot atomic sits on its own cache line: spinners read GEN while chunk
// claims and completions hammer NEXT and DONE.
#[repr(align(64))]
struct Line<T>(T);
static GEN: Line<AtomicU32> = Line(AtomicU32::new(0));
static NEXT: [Line<AtomicU64>; 2] = [Line(AtomicU64::new(0)), Line(AtomicU64::new(0))];
static DONE: Line<AtomicUsize> = Line(AtomicUsize::new(0));
/// Workers inside atomic.wait; notify is skipped while this is zero.
#[cfg(target_feature = "atomics")]
static SLEEPERS: Line<AtomicU32> = Line(AtomicU32::new(0));
/// Job parameters per slot: closure pointer, trampoline, n, grain.
static PARAMS: [[AtomicUsize; 4]; 2] = [const { [const { AtomicUsize::new(0) }; 4] }; 2];
pub static mut THREADS: usize = 1;

/// Spin iterations before an idle worker goes to sleep in atomic.wait.
const SPIN: u32 = 200_000;

unsafe fn work(gen: u32, tid: usize) {
    let slot = (gen & 1) as usize;
    let p = &PARAMS[slot];
    let mut did = 0;
    loop {
        let v = NEXT[slot].0.fetch_add(1, Acquire);
        let c = v as u32 as usize;
        if c >= (v >> 32) as usize {
            break;
        }
        let call = core::mem::transmute::<usize, Trampoline>(p[1].load(Relaxed));
        let (n, grain) = (p[2].load(Relaxed), p[3].load(Relaxed));
        let lo = c * grain;
        let hi = if lo + grain < n { lo + grain } else { n };
        call(p[0].load(Relaxed) as *const (), lo, hi, tid);
        did += 1;
    }
    if did > 0 {
        DONE.0.fetch_add(did, Release);
    }
}

/// Runs f over [0, n) in chunks of `grain` on all threads and waits for it.
pub unsafe fn par<F: Fn(usize, usize, usize)>(n: usize, grain: usize, f: &F) {
    if THREADS <= 1 || n <= grain {
        f(0, n, 0);
        return;
    }
    let chunks = (n + grain - 1) / grain;
    let fp = [f as *const F as usize, call::<F> as Trampoline as usize];
    let gen = GEN.0.load(Relaxed).wrapping_add(1);
    let slot = (gen & 1) as usize;
    for (a, v) in PARAMS[slot].iter().zip([fp[0], fp[1], n, grain]) {
        a.store(v, Relaxed);
    }
    DONE.0.store(0, Relaxed);
    NEXT[slot].0.store((chunks as u64) << 32, Release);
    GEN.0.store(gen, SeqCst);
    wake();
    work(gen, 0);
    while DONE.0.load(Acquire) < chunks {
        core::hint::spin_loop();
    }
}

#[cfg(target_feature = "atomics")]
fn wake() {
    if SLEEPERS.0.load(SeqCst) != 0 {
        unsafe { core::arch::wasm32::memory_atomic_notify(GEN.0.as_ptr() as *mut i32, u32::MAX) };
    }
}
#[cfg(not(target_feature = "atomics"))]
fn wake() {}

/// Entry point of a worker thread; never returns. `tid` runs from 1 to
/// threads - 1 (the calling thread is 0) and selects the worker's scratch.
#[no_mangle]
pub unsafe extern "C" fn worker_loop(tid: u32) {
    if tid == 0 || tid as usize >= crate::MAXT {
        return; // no scratch slot for this id
    }
    let mut seen = GEN.0.load(Acquire);
    loop {
        let mut spins = 0u32;
        loop {
            let g = GEN.0.load(Acquire);
            if g != seen {
                seen = g;
                break;
            }
            spins += 1;
            if spins > SPIN {
                #[cfg(target_feature = "atomics")]
                {
                    // Registered before the wait re-checks GEN, so a publisher
                    // that misses the count has already changed GEN.
                    SLEEPERS.0.fetch_add(1, SeqCst);
                    core::arch::wasm32::memory_atomic_wait32(GEN.0.as_ptr() as *mut i32, seen as i32, -1);
                    SLEEPERS.0.fetch_sub(1, SeqCst);
                }
                spins = 0;
            } else {
                core::hint::spin_loop();
            }
        }
        work(seen, tid as usize);
    }
}

/// Wakes idle workers ahead of a run so they are spinning by the first job.
#[no_mangle]
pub extern "C" fn warm() {
    wake();
}

/// Number of threads taking part in each job, the caller included, clamped to
/// 1..=MAXT (8 in the threaded build).
#[no_mangle]
pub unsafe extern "C" fn set_threads(n: u32) {
    THREADS = (n as usize).clamp(1, crate::MAXT);
}

/// Allocates `bytes` that are never freed and returns the 16 byte aligned end,
/// for use as a worker's stack top or TLS block.
#[no_mangle]
pub extern "C" fn alloc_stack(bytes: usize) -> usize {
    let v: Vec<u8> = vec![0; bytes];
    let p = v.as_ptr() as usize;
    core::mem::forget(v);
    (p + bytes) & !15
}
