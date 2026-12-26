---
name: editing-cordis-compositions
description: Use when creating, changing, or validating a Cordis composition for this harness — writing or editing an agent preset, adding or removing a plugin row, deciding whether something belongs to the host composition or to one session, checking whether a preset you authored actually mounts, or diagnosing a row that mounted but contributed nothing.
---

# Editing Cordis compositions

Every capability in this harness is a plugin row in a `cordis.yml`. There is no separate configuration language: changing what an agent can do means changing which rows are composed for it.

## Off-limits

Never edit, delete, or overwrite a preset that ships with the deployment. To change what a shipped preset does, copy it and edit the copy. Locally authored presets under the user root are yours to create, edit, and delete.

## Decide the plane first

The host composition owns process-wide registries and cross-session services. An agent preset owns one session's tools, persona, prompt sections, and compaction policy. Keep a service with consumers outside the agent plane on the host; do not move the subagent registry into a preset.

A preset is a directory holding one `agent.cordis.yml`, optionally beside a `preset.yml` carrying display metadata. Write the metadata too: a preset without it shows up in every picker as its bare directory name.

## Verifying a change

Mount-validate the finished preset with the runtime's preset validation capability. Check that every row resolves, every required service is available, and every provider is in the intended realm. A successful file parse alone is not enough: a row that never activates or publishes a process-global service is still a broken composition.

Keep Cordis inspect providers process-safe: use the host's existing `cordis_inspect` capability and do not add another `tool-cordis` row when the host already owns it. Keep dynamic plugin side effects scoped to the current plugin and retain disposers for every subscription.
