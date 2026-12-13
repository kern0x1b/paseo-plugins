#!/usr/bin/env node

import { GitLabClient } from "../server/router/gitlab-client.js";
import { SubscriptionRegistry } from "../server/router/subscriptions.js";
import { GitLabSnapshot } from "../server/router/snapshot.js";
import { loadConfig, saveConfig, getConfigPath } from "../server/router/config.js";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

const args = process.argv.slice(2);
const command = args[0] || "help";

function parseFlags(rawArgs) {
  const flags = {};
  const positional = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (rawArgs[i + 1] && !rawArgs[i + 1].startsWith("--")) {
        flags[key] = rawArgs[i + 1];
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  return { flags, positional };
}

function printHelp() {
  console.log(`
gitlab-agent-router (gitlab / paseo-gitlab) - Event Router CLI for AI Fleets

USAGE:
  gitlab <command> [arguments...] [options...]

COMMANDS:
  whoami                           Test authentication and print current GitLab user
  snapshot                         Print everything currently waiting on you as paseo-channel/v1 JSON
                                   (pending to-dos, open MRs you author/review/are assigned, assigned issues)

  subscribe                        Subscribe a Paseo agent to receive real-time push events
                                   Options: --agent <id> [--mr <iid>] [--issue <iid>] [--type <type>] [--project <id>]
  unsubscribe                      Remove an active subscription
                                   Options: --id <sub_id> | --agent <id> | --mr <iid> | --issue <iid>
  subscriptions (subs)             List all active subscriptions & current coordinator
  set-coordinator <agent-id>       Set the default Coordinator Paseo Agent (pass 'none' or --clear to unset)
  unset-coordinator                Clear the default Coordinator Paseo Agent

  daemon status|stop               Inspect or stop a legacy background router (the router now runs in the gitlab plugin)
                                   Options: --interval <seconds> (default: 60s) --dry-run (log dispatches instead of sending)
  config [key=value...]            View or update configuration
                                   (Config file: ${getConfigPath()})

EXAMPLES:
  gitlab whoami
  gitlab subscribe --agent agent-worker-1 --mr 101
  gitlab set-coordinator agent-coord-1
`);
}

async function main() {
  const { flags, positional } = parseFlags(args.slice(1));
  const client = new GitLabClient();
  const registry = new SubscriptionRegistry();

  try {
    switch (command) {
      case "help":
      case "--help":
      case "-h": {
        printHelp();
        break;
      }

      case "whoami": {
        const user = await client.getCurrentUser();
        console.log(`User:     ${user.name} (@${user.username})`);
        console.log(`ID:       ${user.id}`);
        console.log(`Email:    ${user.email}`);
        console.log(`Web URL:  ${user.web_url}`);
        break;
      }

      case "snapshot": {
        const snapshot = await new GitLabSnapshot({ client }).collect();
        console.log(JSON.stringify(snapshot, null, 2));
        break;
      }

      case "subscribe": {
        const agentId = flags.agent || flags.agent_id || positional[0];
        if (!agentId) {
          console.error("Error: --agent <id> is required.");
          process.exit(1);
        }

        const sub = registry.add({
          agentId,
          projectId: flags.project || client.defaultProjectId,
          mrIid: flags.mr || flags.mr_iid,
          issueIid: flags.issue || flags.issue_iid,
          eventType: flags.type || flags.event_type,
          author: flags.author || flags.user || flags.from,
          ref: flags.ref || flags.branch,
        });

        console.log(`Subscribed agent ${sub.agentId} (ID: ${sub.id})`);
        if (sub.mrIid) console.log(`  MR: !${sub.mrIid}`);
        if (sub.issueIid) console.log(`  Issue: #${sub.issueIid}`);
        if (sub.ref) console.log(`  Ref/Branch: ${sub.ref}`);
        if (sub.author) console.log(`  Author: @${sub.author}`);
        if (sub.eventType) console.log(`  Event Type: ${sub.eventType}`);
        break;
      }

      case "unsubscribe": {
        const count = registry.remove({
          id: flags.id,
          agentId: flags.agent || flags.agent_id,
          mrIid: flags.mr || flags.mr_iid,
          issueIid: flags.issue || flags.issue_iid,
          ref: flags.ref || flags.branch,
          author: flags.author || flags.user || flags.from,
        });
        console.log(`Removed ${count} subscription(s).`);
        break;
      }

      case "subscriptions":
      case "subs": {
        const coordinator = registry.getCoordinator();
        const subs = registry.list();

        console.log(`Coordinator Agent: ${coordinator || "(none configured)"}`);
        console.log(`Active Subscriptions (${subs.length}):`);
        for (const s of subs) {
          console.log(
            `- [${s.id}] Agent: ${s.agentId} | Project: ${s.projectId} | MR: ${s.mrIid || "*"} | Issue: ${s.issueIid || "*"} | Ref: ${s.ref || "*"} | Author: ${s.author || "*"} | Type: ${s.eventType || "*"}`,
          );
        }
        break;
      }

      case "unset-coordinator":
      case "clear-coordinator": {
        registry.setCoordinator(null);
        console.log("GitLab coordinator agent cleared.");
        break;
      }

      case "set-coordinator": {
        const agentId = positional[0] || flags.agent;
        if (!agentId || agentId === "none" || agentId === "clear" || flags.clear) {
          registry.setCoordinator(null);
          console.log("GitLab coordinator agent cleared.");
          break;
        }
        registry.setCoordinator(agentId);
        console.log(`GitLab coordinator agent set to: ${agentId}`);
        break;
      }

      case "daemon": {
        const subCmd = positional[0] || "start";
        const stateFile = path.join(os.homedir(), ".config", "gitlab-router", "daemon-state.json");

        if (subCmd === "status") {
          if (fs.existsSync(stateFile)) {
            const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
            if (state.pid) {
              try {
                process.kill(state.pid, 0);
                console.log(JSON.stringify(state, null, 2));
                break;
              } catch (err) {
                if (err.code !== "ESRCH") throw err;
                fs.unlinkSync(stateFile);
              }
            }
          }
          console.log(
            JSON.stringify({ running: false, activeSubscriptions: registry.list().length }, null, 2),
          );
          break;
        }

        if (subCmd === "stop") {
          if (fs.existsSync(stateFile)) {
            const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
            if (state.pid) {
              process.kill(state.pid, "SIGTERM");
              fs.unlinkSync(stateFile);
              console.log(`Stopped GitLab daemon PID ${state.pid}`);
              break;
            }
          }
          console.log("No active daemon was running.");
          break;
        }

        console.error(
          "The event router runs inside Paseo as the gitlab plugin. Check it with 'paseo plugin ls' and 'paseo plugin logs gitlab'.",
        );
        process.exit(1);
      }

      case "config": {
        if (positional.length === 0 && Object.keys(flags).length === 0) {
          console.log(JSON.stringify(loadConfig(), null, 2));
        } else {
          const updates = {};
          for (const item of positional) {
            const [k, v] = item.split("=");
            if (k && v !== undefined) updates[k] = v;
          }
          for (const [k, v] of Object.entries(flags)) {
            updates[k] = v;
          }
          const saved = saveConfig(updates);
          console.log("Updated configuration:");
          console.log(JSON.stringify(saved, null, 2));
        }
        break;
      }

      default: {
        console.error(`Unknown command: ${command}`);
        printHelp();
        process.exit(1);
      }
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

main();
