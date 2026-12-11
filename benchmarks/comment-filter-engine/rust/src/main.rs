use comment_filter_engine::{filter_thread, parse_workload, prepare_engine, RunScratch};
use std::env;
use std::fs;
use std::time::Instant;

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        eprintln!("Usage: engine-rs <workload.bin> [warmup] [rounds]");
        std::process::exit(1);
    }
    let warmup: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(10);
    let rounds: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(30);

    let bytes = fs::read(&args[1]).expect("Failed to read workload");
    let workload = parse_workload(&bytes);

    let t_prep = Instant::now();
    let engine = prepare_engine(&workload);
    let prep_ms = t_prep.elapsed().as_secs_f64() * 1000.0;

    let mut scratch = RunScratch::new(engine.rules.len());
    let mut durations = Vec::with_capacity(rounds);
    let mut final_kept = 0u32;
    let mut final_digest = 0u64;

    for round in 0..(warmup + rounds) {
        let compute_digest = round == warmup + rounds - 1;
        let t0 = Instant::now();
        let (kept, digest) = filter_thread(&engine, &workload.comments, &mut scratch, compute_digest);
        let elapsed = t0.elapsed().as_secs_f64() * 1000.0;
        if round >= warmup {
            durations.push(elapsed);
        }
        if compute_digest {
            final_kept = kept;
            final_digest = digest;
        }
    }

    durations.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let avg = durations.iter().sum::<f64>() / durations.len() as f64;
    println!(
        "{{\"lang\":\"rust-native\",\"prepareMs\":{:.4},\"medianMs\":{:.4},\"averageMs\":{:.4},\"minMs\":{:.4},\"kept\":{},\"digest\":\"{:016x}\"}}",
        prep_ms,
        durations[durations.len() / 2],
        avg,
        durations[0],
        final_kept,
        final_digest
    );
}
