import { startIndexerServer } from "./server";

export * from "./ffi";
export * from "./decoders";
export * from "./pda";
export * from "./genesis";
export * from "./projector";
export * from "./rpc_sync";
export * from "./devnet-proofs";
export * from "./server";

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 4000);
  const runtime = startIndexerServer({ port });
  if (runtime.ready) {
    await runtime.ready.catch((err) => {
      console.warn(
        `[indexer-api] Initial Devnet bootstrap warning: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }
  const conservation = runtime.arena.verifyConservation();
  const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(2);
  console.log(
    `[indexer-api] MERIDIAN SVM Gateway listening on http://localhost:${runtime.server.port} (ws://localhost:${runtime.server.port}/ws, mode=${runtime.rpcSync ? "devnet-rpc-sync" : "rust-svm-ffi-arena"}, programId=${runtime.programId.toBase58()})`
  );
  console.log(
    `[indexer-api] Ready slot=${conservation.slot} markets=${runtime.genesis.markets.size} drift=${conservation.driftMicroUsdc} uUSDC ok=${conservation.conservationOk} rss=${rssMb}MB`
  );

  const shutdown = () => {
    runtime.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
