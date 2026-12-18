// Runs in its own process: prints its pid and stays alive until it is killed.

process.stdout.write(`${process.pid}\n`);
setInterval(() => undefined, 1_000);
