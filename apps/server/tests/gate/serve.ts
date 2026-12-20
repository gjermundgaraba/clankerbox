import { writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import path from "node:path";

const [run, id] = process.argv.slice(2);

if (run === undefined || id === undefined) {
  throw new Error("usage: serve.ts <run-dir> <host-id>");
}

const gate = path.join(run, "hosts", id);

createServer((host) => {
  const plane = connect(path.join(run, "server.sock"));

  const close = () => {
    host.destroy();
    plane.destroy();
  };

  for (const socket of [host, plane]) {
    socket.on("error", close);
    socket.on("close", close);
  }

  host.pipe(plane);
  plane.pipe(host);
}).listen(`${gate}.sock`, () => {
  writeFileSync(`${gate}.gate.pid`, `${process.pid}\n`);
});
