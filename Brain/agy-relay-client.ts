// Standalone stdio-to-Unix-socket client. Copied beside the sockets at birth.
// No house imports, credentials, protocol parsing or diagnostics on stdout.
import { connect } from "node:net";
const socket = connect(process.argv[2]);
socket.on("connect", () => {
  // The house owns server lifetime. Keep draining replies after stdin EOF;
  // half-closing a Unix socket truncates replies on some Bun versions.
  process.stdin.pipe(socket, { end: false });
  socket.pipe(process.stdout);
});
socket.on("error", () => { process.exitCode = 1; socket.destroy(); });
socket.on("close", () => { process.stdin.destroy(); });
process.stdout.on("error", () => socket.destroy());
