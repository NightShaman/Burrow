// agy starts this stateless stdio MCP transport in its isolated profile. No
// credentials, runtime imports, or tool implementations in the child process.
import { connect } from 'node:net';
const socket = connect(process.argv[2]);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.stdin.destroy());
process.stdin.pipe(socket).pipe(process.stdout);
