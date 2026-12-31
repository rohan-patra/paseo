/**
 * Fork-only. Paseo clients draw a shell call from its command and output alone, so the agent's own
 * summary of the call travels as a comment line above the command, which does not change what runs.
 */
export function withCommandDescription(command: string, description: unknown): string {
  if (!command || typeof description !== "string") return command;
  const line = description.replace(/\s+/g, " ").trim();
  if (!line) return command;
  const comment = `# ${line}`;
  return command.startsWith(`${comment}\n`) ? command : `${comment}\n${command}`;
}
