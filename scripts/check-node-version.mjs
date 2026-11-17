const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);

if (major !== 22 || minor < 12) {
  console.error(`My Mate requires Node.js 22.12.x or newer within the Node 22 line. Current: ${process.version}`);
  process.exit(1);
}

console.log(`Node.js baseline verified: ${process.version}`);
