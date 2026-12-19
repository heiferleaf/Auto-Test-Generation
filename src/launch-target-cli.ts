import { runLaunchTarget } from './mcp/launch-target';

try {
  const target = await runLaunchTarget({
    root: process.cwd(),
    name: process.argv[2],
    port: process.env.CDP_PORT,
    detached: true,
  });
  console.log(`${target.label ?? target.name} ${target.jsonUrl}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
