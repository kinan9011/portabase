import * as nodeCrypto from "node:crypto";
import {createPrivateKey, randomBytes, sign as rsaSign} from "node:crypto";
import {readFileSync, writeFileSync} from "node:fs";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {verifyEnvelope, type Envelope} from "@/fork/agent-channel/envelope";
import {encryptPayload, payloadSha256} from "@/fork/agent-channel/payload";
import {validatePayload} from "@/fork/agent-channel/tasks";
import {COMPOSE_TASK_TYPES, HOST_FACTS_CAPABILITY, HOST_FACTS_TASK_TYPES, MIRROR_CAPABILITY, MIRROR_TASK_TYPES, QUIESCE_TASK_TYPES, RESTORE_TASK_TYPES, RUNNER_CAPABILITY, RUNNER_TASK_TYPES, SETTLE_PROBE_CAPABILITY, SETTLE_TASK_TYPES, SIGN_DOMAIN, TEST_RESTORE_TASK_TYPES, TASK_REQUIRES, TARGETED_TASK_TYPES} from "@/fork/agent-channel/vocab";
import {canonicalJson} from "@/fork/canonical";
import {buildManifest} from "@/fork/manifest/build";
import {signManifest} from "@/fork/manifest/sign";
import {verifyManifestBundle} from "@/fork/manifest/verify";
import {MIRROR_AGENT_CODES, RESTORE_REASONS} from "@/fork/restore-tasks/codes";
import {MirrorHeader} from "@/fork/mirror/payload-schema";
import {RunnerProbePayload} from "@/fork/runner/payload-schema";
import {testKeypair} from "@/fork/__tests__/w14-fixtures";
import {signManifestV2Test, signRaw, v2FromV1} from "@/fork/__tests__/w14c-v2-fixtures";

/**
 * Cross-language vectors of the W17-i restore tasks (plan-W17 i-3) + the W17-ii compose tasks (plan-W17-ii ii-1). The dashboard code signs / builds them; the Rust agent (`src/fork/tests/restore_vectors.json`)
 * must decide exactly as recorded. Fixed clock inside the file, injected on both sides; TEST-ONLY keys; no secrets.
 * Generator: `W17_VECTORS_OUT=<agent>/src/fork/tests/restore_vectors.json pnpm exec vitest run --project unit w17-restore-task-vectors`.
 */
const NOW = 1794052800; // 2026-11-07T12:00:00Z
const AGENT = "11111111-1111-4111-8111-111111111111";
const OTHER_AGENT = "33333333-3333-4333-8333-333333333333";
const ENROLL = "22222222-2222-4222-8222-222222222222";
const STACK = "44444444-4444-4444-8444-444444444444";
const RP = "55555555-5555-4555-8555-555555555555";
const OTHER_RP = "66666666-6666-4666-8666-666666666666";
const RESTORE = "77777777-7777-4777-8777-777777777777";
const PLAN = "88888888-8888-4888-8888-888888888888";
const HEX = (c: string) => c.repeat(64);

const header = (o: Record<string, unknown> = {}) => ({v: 1, restore_id: RESTORE, plan_id: PLAN, plan_hash: HEX("a"), stack_id: STACK, rp_id: RP, purpose: "restore", mode: "selective", host_role: "test", approvals: [], workspace: "/srv/restore/app", project: "app", ...o});
function composeRef(o: Record<string, unknown> = {}) { return {dir: "/srv/restore/app/compose", override_yml: null, env: {}, path_map: [{from: "/opt/stack/www", to: "/srv/restore/app/files/www"}], ...o}; }
const MIRROR_ROOT = "/srv/portabase-mirrors";
const MIRROR_WS = `${MIRROR_ROOT}/pbm-demo-r1`;
const mheader = (o: Record<string, unknown> = {}) => ({v: 1, restore_id: RESTORE, plan_id: PLAN, plan_hash: HEX("a"), stack_id: STACK, rp_id: RP, purpose: "mirror", mode: "new_stack", host_role: "runner", approvals: [], workspace: MIRROR_WS, project: "pbm-demo-r1", ...o});
const mcompose = (o: Record<string, unknown> = {}) => ({dir: `${MIRROR_WS}/compose`, override_yml: null, env: {}, path_map: [{from: "/srv/app", to: `${MIRROR_WS}/binds/srv/app`}], ...o});
const mspec = (o: Record<string, unknown> = {}) => ({v: 1, compiler: 1, project: "pbm-demo-r1", workspace: MIRROR_WS, source_view_sha256: HEX("1"), rules_sha256: HEX("2"), access: {service: "web", target: 80, host_port: 41000},
    view: {name: "pbm-demo-r1", services: {web: {image: "nginx:1"}}}, env: {web: {A: "keep"}}, credential_resets: [{service: "db", engine: "postgresql", user_key: "POSTGRES_USER", password_key: "POSTGRES_PASSWORD"}], kept_production_secrets: [], ...o});
const samples = {
    restore_probe: {v: 1},
    restore_stage: {...header(), manifest: {json_b64: "e30=", sig_b64: "AAAA", sha256: HEX("b")}, artifacts: [{index: 0, source: "archive", url: "https://minio.example.test/b/o?X-Amz-Signature=x"}], paths: [{index: 0, dest: "/srv/restore/app/files/app"}]},
    restore_apply: {...header(), manifest_sha256: HEX("b"), volumes: [{index: 1, name: "app_appdata", compose_volume: "appdata"}], sqlite: [], networks: [{name: "app_default"}], unpack: []},
    restore_cleanup: {...header(), workspace_remove: true, volumes: true, networks: true, containers: false},
    compose_render: {...header(), manifest_sha256: HEX("b"), compose: composeRef()},
    restore_db: {...header(), manifest_sha256: HEX("b"), compose: composeRef(), compose_sha256: HEX("c"), approval: null, dbs: [{index: 1, service: "db"}]},
    compose_up: {...header(), manifest_sha256: HEX("b"), compose: composeRef(), compose_sha256: HEX("c"), approval: null, volumes: ["app_appdata"]},
    // W-TR (ADR-007 A16): engine integrity checks of a data-only TEST restore
    restore_verify: {...header({purpose: "test_restore", mode: "new_stack"}), manifest_sha256: HEX("b"), checks: [{index: 0, engine: "sqlite"}, {index: 1, engine: "postgresql"}]},
    // #149 (D8): read-only settle probe after compose_up. `settle_seconds: 0` so the agent's payload test never waits.
    restore_settle_probe: {...header(), settle_seconds: 0, expected_services: ["web", "db"]},
    // #141 (D10): read-only host facts; NO restore header (asked before a plan exists). References only: the agent never pulls.
    restore_host_facts: {v: 1, images: ["ghcr.io/org/app:1.2.3", "postgres:16"]},
    // W21 (ADR-008): runner isolation probe
    // W22a (plan-W22a §3.3): the nine mirror tasks (a runner executes them; workspace = <mirror root>/<project>)
    mirror_probe: {v: 1, workspace: MIRROR_WS},
    mirror_stage: {...mheader(), manifest: {json_b64: "e30=", sig_b64: "AAAA", sha256: HEX("b")}, artifacts: [{index: 0, source: "archive", url: "https://minio.example.test/b/o?X-Amz-Signature=x"}], paths: [{index: 0, dest: `${MIRROR_WS}/binds/srv/app`}]},
    mirror_apply: {...mheader(), manifest_sha256: HEX("b"), volumes: [{index: 1, name: "pbm-demo-r1_appdata", compose_volume: "appdata"}], sqlite: [], networks: [], unpack: []},
    mirror_render: {...mheader(), manifest_sha256: HEX("b"), compose: mcompose()},
    mirror_finalize: {...mheader(), manifest_sha256: HEX("b"), compose: mcompose(), spec: mspec(), spec_sha256: HEX("c"), limits: {mem_bytes: 1073741824, pids: 512, nano_cpus: 1000000000}},
    mirror_db: {...mheader(), manifest_sha256: HEX("b"), final_sha256: HEX("e"), dbs: [{index: 1, service: "db"}], resets: [{service: "db", engine: "postgresql", user_key: "POSTGRES_USER", password_key: "POSTGRES_PASSWORD"}]},
    mirror_up: {...mheader(), final_sha256: HEX("e"), volumes: ["pbm-demo-r1_appdata"]},
    mirror_check: {...mheader(), final_sha256: HEX("e"), access: {service: "web", target: 80}, http_path: "/", wait_s: 120},
    mirror_wipe: {...mheader()},
    mirror_stop: {...mheader()},
    // W24: private access route (switch / remove) of a mirror
    mirror_route: {...mheader(), action: "switch", mirror_id: "88888888-8888-4888-8888-888888888888", route_port: 41500, service: "web", target: 80, http_path: "/"},
    runner_probe: {v: 1, probe_id: "99999999-9999-4999-8999-999999999999", targets_sha256: HEX("d"), timeout_ms: 1500, targets: [{id: "t01", kind: "tcp", host: "10.20.30.40", port: 25}, {id: "t02", kind: "dns_tcp", host: "10.20.30.53", port: 53}, {id: "t03", kind: "dns_name", host: "example.com"}]},
} as const;
const ALL_TYPES = [...RESTORE_TASK_TYPES, ...COMPOSE_TASK_TYPES, ...TEST_RESTORE_TASK_TYPES, ...SETTLE_TASK_TYPES, ...HOST_FACTS_TASK_TYPES] as const;

type PCase = {type: string; name: string; payload: unknown; schema_valid: boolean; agent: string};
function payloadCases(): PCase[] {
    const out: PCase[] = [];
    for (const type of ALL_TYPES) out.push({type, name: `${type}_valid`, payload: samples[type], schema_valid: true, agent: "ok"});
    const bad = (type: keyof typeof samples, name: string, payload: unknown, schema_valid = false, agent = "payload_invalid") => out.push({type, name, payload, schema_valid, agent});
    const s = samples;
    bad("restore_probe", "probe_unknown_key", {...s.restore_probe, x: 1});
    bad("restore_probe", "probe_relative_workspace", {v: 1, workspace: "srv/x"});
    bad("restore_stage", "stage_unknown_key", {...s.restore_stage, extra: true});
    bad("restore_stage", "stage_missing_header_field", (({restore_id: _r, ...rest}) => rest)(s.restore_stage));
    bad("restore_stage", "stage_relative_dest", {...s.restore_stage, paths: [{index: 0, dest: "srv/restore/app/x"}]});
    bad("restore_stage", "stage_dotdot_dest", {...s.restore_stage, paths: [{index: 0, dest: "/srv/restore/app/../../etc"}]});
    bad("restore_stage", "stage_dollar_dest", {...s.restore_stage, paths: [{index: 0, dest: "/srv/restore/app/$HOME"}]});
    bad("restore_stage", "stage_tilde_dest", {...s.restore_stage, paths: [{index: 0, dest: "/srv/restore/app/~root"}]});
    bad("restore_stage", "stage_trailing_slash_dest", {...s.restore_stage, paths: [{index: 0, dest: "/srv/restore/app/x/"}]});
    bad("restore_stage", "stage_double_slash_dest", {...s.restore_stage, paths: [{index: 0, dest: "/srv/restore//app/x"}]});
    bad("restore_stage", "stage_control_char_dest", {...s.restore_stage, paths: [{index: 0, dest: "/srv/restore/app/a\u0007b"}]});
    bad("restore_stage", "stage_bad_source", {...s.restore_stage, artifacts: [{index: 0, source: "restic", url: "https://x.example/"}]});
    bad("restore_stage", "stage_bad_purpose", {...s.restore_stage, purpose: "drill"});
    bad("restore_stage", "stage_bad_mode_existing_stack", {...s.restore_stage, mode: "existing_stack"});
    bad("restore_apply", "apply_volume_name_with_slash", {...s.restore_apply, volumes: [{index: 1, name: "a/b", compose_volume: "b"}]});
    bad("restore_apply", "apply_sqlite_absolute", {...s.restore_apply, sqlite: [{index: 2, volume: "app_appdata", relative_path: "/etc/x.db"}]});
    bad("restore_apply", "apply_sqlite_dotdot", {...s.restore_apply, sqlite: [{index: 2, volume: "app_appdata", relative_path: "../x.db"}]});
    bad("restore_apply", "apply_missing_manifest_sha", (({manifest_sha256: _m, ...rest}) => rest)(s.restore_apply));
    bad("restore_cleanup", "cleanup_flag_not_bool", {...s.restore_cleanup, volumes: "yes"});
    bad("restore_cleanup", "cleanup_unknown_key", {...s.restore_cleanup, wipe: true});
    // schema-valid but semantically refused by the agent (header rules, DD5/DD17)
    bad("restore_apply", "test_restore_with_volume", {...s.restore_apply, purpose: "test_restore"}, true, "mode_unsupported");
    bad("restore_stage", "production_without_approval", {...s.restore_stage, host_role: "production", approvals: []}, true, "approval_missing");
    // ---- W17-ii compose types ----
    const ref = (o: Record<string, unknown>) => composeRef(o);
    bad("compose_render", "render_unknown_key", {...s.compose_render, extra: 1});
    bad("compose_render", "render_env_key_compose_file", {...s.compose_render, compose: ref({env: {COMPOSE_FILE: "x"}})}, false, "override_invalid");
    bad("compose_render", "render_env_key_path", {...s.compose_render, compose: ref({env: {PATH: "/x"}})}, false, "override_invalid");
    bad("compose_render", "render_env_value_newline", {...s.compose_render, compose: ref({env: {A: "x\ny"}})}, false, "override_invalid");
    bad("compose_render", "render_override_too_large", {...s.compose_render, compose: ref({override_yml: "a".repeat(64 * 1024 + 1)})}, false, "override_invalid");
    bad("compose_render", "render_path_map_to_outside_workspace", {...s.compose_render, compose: ref({path_map: [{from: "/opt/stack/www", to: "/etc/www"}]})}, true, "path_not_allowed");
    bad("compose_render", "render_dir_outside_workspace", {...s.compose_render, compose: ref({dir: "/etc"})}, true, "path_not_allowed");
    bad("compose_render", "render_relative_dir", {...s.compose_render, compose: ref({dir: "srv/restore/app/compose"})});
    bad("compose_render", "render_missing_manifest_sha", (({manifest_sha256: _m, ...rest}) => rest)(s.compose_render));
    bad("restore_db", "db_empty_dbs", {...s.restore_db, dbs: []});
    bad("restore_db", "db_unknown_key", {...s.restore_db, extra: 1});
    bad("restore_db", "db_bad_service", {...s.restore_db, dbs: [{index: 1, service: "a b"}]});
    bad("restore_db", "db_missing_compose_sha", (({compose_sha256: _m, ...rest}) => rest)(s.restore_db));
    bad("compose_up", "up_unknown_key", {...s.compose_up, extra: 1});
    bad("compose_up", "up_volume_with_slash", {...s.compose_up, volumes: ["a/b"]});
    // ---- W-TR restore_verify ----
    bad("restore_verify", "verify_unknown_key", {...s.restore_verify, extra: 1});
    bad("restore_verify", "verify_engine_mysql", {...s.restore_verify, checks: [{index: 0, engine: "mysql"}]});
    bad("restore_verify", "verify_empty_checks", {...s.restore_verify, checks: []});
    bad("restore_verify", "verify_check_unknown_key", {...s.restore_verify, checks: [{index: 0, engine: "sqlite", path: "/x"}]});
    bad("restore_verify", "verify_missing_manifest_sha", (({manifest_sha256: _m, ...rest}) => rest)(s.restore_verify));
    bad("restore_verify", "verify_purpose_restore", {...s.restore_verify, purpose: "restore", mode: "selective"}, true, "mode_unsupported");
    bad("restore_verify", "verify_duplicate_index", {...s.restore_verify, checks: [{index: 0, engine: "sqlite"}, {index: 0, engine: "postgresql"}]}, true, "payload_invalid");
    bad("compose_up", "up_missing_approval_key", (({approval: _m, ...rest}) => rest)(s.compose_up));
    // ---- #149 restore_settle_probe: strict body (settle_seconds 0..=120 integer, expected_services <= 64 DISTINCT names) on the standard 12-key header ----
    bad("restore_settle_probe", "settle_unknown_key", {...s.restore_settle_probe, extra: 1});
    bad("restore_settle_probe", "settle_seconds_121", {...s.restore_settle_probe, settle_seconds: 121});
    bad("restore_settle_probe", "settle_seconds_negative", {...s.restore_settle_probe, settle_seconds: -1});
    bad("restore_settle_probe", "settle_seconds_float", {...s.restore_settle_probe, settle_seconds: 1.5});
    bad("restore_settle_probe", "settle_seconds_string", {...s.restore_settle_probe, settle_seconds: "5"});
    bad("restore_settle_probe", "settle_expected_65_names", {...s.restore_settle_probe, expected_services: Array.from({length: 65}, (_, i) => `s${i}`)});
    bad("restore_settle_probe", "settle_expected_duplicate", {...s.restore_settle_probe, expected_services: ["web", "web"]});
    bad("restore_settle_probe", "settle_expected_space", {...s.restore_settle_probe, expected_services: ["a b"]});
    bad("restore_settle_probe", "settle_expected_leading_dash", {...s.restore_settle_probe, expected_services: ["-x"]});
    bad("restore_settle_probe", "settle_expected_not_array", {...s.restore_settle_probe, expected_services: "web"});
    bad("restore_settle_probe", "settle_missing_header_field", (({restore_id: _r, ...rest}) => rest)(s.restore_settle_probe));
    bad("restore_settle_probe", "settle_production_without_approval", {...s.restore_settle_probe, host_role: "production", approvals: []}, true, "approval_missing");
    // ---- #141 restore_host_facts: strict {v: 1, images}; <= 64 DISTINCT references of the agent's grammar (1..=512 of [A-Za-z0-9._/:@-], first alphanumeric, no "..", no "//") ----
    const hf = (images: unknown, o: Record<string, unknown> = {}) => ({v: 1, images, ...o});
    out.push({type: "restore_host_facts", name: "host_facts_empty_images_ok", payload: hf([]), schema_valid: true, agent: "ok"});
    out.push({type: "restore_host_facts", name: "host_facts_64_refs_512_bytes_ok", payload: hf(Array.from({length: 64}, (_, i) => `r${String(i).padStart(2, "0")}/${"a".repeat(508)}`)), schema_valid: true, agent: "ok"});
    out.push({type: "restore_host_facts", name: "host_facts_digest_ref_ok", payload: hf([`ghcr.io/org/app:1.2.3@sha256:${HEX("a")}`]), schema_valid: true, agent: "ok"});
    bad("restore_host_facts", "host_facts_unknown_key", hf(["postgres:16"], {extra: 1}));
    bad("restore_host_facts", "host_facts_v2", hf(["postgres:16"], {v: 2}));
    bad("restore_host_facts", "host_facts_v_missing", {images: ["postgres:16"]});
    bad("restore_host_facts", "host_facts_images_missing", {v: 1});
    bad("restore_host_facts", "host_facts_images_not_array", hf("postgres:16"));
    bad("restore_host_facts", "host_facts_65_refs", hf(Array.from({length: 65}, (_, i) => `img${i}:1`)));
    bad("restore_host_facts", "host_facts_duplicate_ref", hf(["postgres:16", "postgres:16"]));
    bad("restore_host_facts", "host_facts_empty_ref", hf([""]));
    bad("restore_host_facts", "host_facts_513_byte_ref", hf(["a".repeat(513)]));
    bad("restore_host_facts", "host_facts_leading_dash", hf(["-postgres:16"]));
    bad("restore_host_facts", "host_facts_leading_dot", hf([".postgres:16"]));
    bad("restore_host_facts", "host_facts_space", hf(["postgres 16"]));
    bad("restore_host_facts", "host_facts_dot_dot", hf(["repo/../etc:1"]));
    bad("restore_host_facts", "host_facts_double_slash", hf(["repo//app:1"]));
    bad("restore_host_facts", "host_facts_question_mark", hf(["app:1?x=1"]));
    bad("restore_host_facts", "host_facts_hash", hf(["app:1#x"]));
    bad("restore_host_facts", "host_facts_percent", hf(["app%2e:1"]));
    bad("restore_host_facts", "host_facts_non_ascii", hf(["äpp:1"]));
    bad("restore_host_facts", "host_facts_ref_not_string", hf([7]));
    bad("restore_host_facts", "host_facts_with_restore_header", {...header(), images: []});
    return out;
}

/** W22a: forged-input corpus of the nine mirror payloads. `schema_valid` = what the TS schema says; `agent` = what the Rust engine must answer for a schema-valid row. */
function mirrorPayloadCases(): PCase[] {
    const out: PCase[] = [];
    const s = samples;
    const ok = (type: keyof typeof samples) => out.push({type, name: `${type}_valid`, payload: s[type], schema_valid: true, agent: "ok"});
    for (const t of MIRROR_TASK_TYPES) ok(t);
    const bad = (type: keyof typeof samples, name: string, payload: unknown, schema_valid = false, agent = "payload_invalid") => out.push({type, name, payload, schema_valid, agent});
    const drop = (o: Record<string, unknown>, k: string) => Object.fromEntries(Object.entries(o).filter(([key]) => key !== k));
    bad("mirror_stage", "stage_host_role_production", {...s.mirror_stage, host_role: "production"});
    bad("mirror_stage", "stage_host_role_test", {...s.mirror_stage, host_role: "test"});
    bad("mirror_stage", "stage_purpose_restore", {...s.mirror_stage, purpose: "restore"});
    bad("mirror_stage", "stage_purpose_test_restore", {...s.mirror_stage, purpose: "test_restore"});
    bad("mirror_stage", "stage_mode_selective", {...s.mirror_stage, mode: "selective"});
    bad("mirror_stage", "stage_mode_existing_stack", {...s.mirror_stage, mode: "existing_stack"});
    bad("mirror_stage", "stage_approvals_nonempty", {...s.mirror_stage, approvals: ["production_target"]});
    bad("mirror_stage", "stage_project_without_prefix", {...s.mirror_stage, project: "demo-r1", workspace: `${MIRROR_ROOT}/demo-r1`});
    bad("mirror_stage", "stage_project_uppercase", {...s.mirror_stage, project: "pbm-Demo"});
    bad("mirror_stage", "stage_workspace_not_ending_with_project", {...s.mirror_stage, workspace: `${MIRROR_ROOT}/other`});
    bad("mirror_stage", "stage_workspace_dotdot", {...s.mirror_stage, workspace: `${MIRROR_ROOT}/../etc/pbm-demo-r1`});
    bad("mirror_stage", "stage_unknown_key", {...s.mirror_stage, extra: 1});
    bad("mirror_stage", "stage_missing_manifest", drop(s.mirror_stage, "manifest"));
    bad("mirror_stage", "stage_dest_dotdot", {...s.mirror_stage, paths: [{index: 0, dest: `${MIRROR_WS}/../../etc`}]});
    bad("mirror_stage", "stage_workspace_outside_mirror_root", {...s.mirror_stage, workspace: "/srv/restore/pbm-demo-r1", paths: [{index: 0, dest: "/srv/restore/pbm-demo-r1/binds/x"}]}, true, "path_not_allowed");
    bad("mirror_apply", "apply_networks_nonempty", {...s.mirror_apply, networks: [{name: "pbm-demo-r1_default"}]});
    bad("mirror_apply", "apply_missing_manifest_sha", drop(s.mirror_apply, "manifest_sha256"));
    bad("mirror_apply", "apply_sqlite_absolute", {...s.mirror_apply, sqlite: [{index: 2, volume: "pbm-demo-r1_appdata", relative_path: "/etc/x.db"}]});
    bad("mirror_render", "render_override_set", {...s.mirror_render, compose: mcompose({override_yml: "services: {}"})});
    bad("mirror_render", "render_env_nonempty", {...s.mirror_render, compose: mcompose({env: {A: "x"}})});
    bad("mirror_render", "render_dir_relative", {...s.mirror_render, compose: mcompose({dir: "srv/x"})});
    bad("mirror_render", "render_path_map_outside_workspace", {...s.mirror_render, compose: mcompose({path_map: [{from: "/srv/app", to: "/etc/app"}]})}, true, "path_not_allowed");
    bad("mirror_finalize", "finalize_spec_sha_not_hex", {...s.mirror_finalize, spec_sha256: "abc"});
    bad("mirror_finalize", "finalize_spec_unknown_key", {...s.mirror_finalize, spec: mspec({extra: 1})});
    bad("mirror_finalize", "finalize_spec_bad_env_action", {...s.mirror_finalize, spec: mspec({env: {web: {A: "reveal"}}})});
    bad("mirror_finalize", "finalize_limits_zero", {...s.mirror_finalize, limits: {mem_bytes: 0, pids: 512, nano_cpus: 1000000000}});
    bad("mirror_finalize", "finalize_limits_above_caps", {...s.mirror_finalize, limits: {mem_bytes: 8589934593, pids: 512, nano_cpus: 1000000000}});
    bad("mirror_finalize", "finalize_limits_pids_above_cap", {...s.mirror_finalize, limits: {mem_bytes: 1073741824, pids: 4097, nano_cpus: 1000000000}});
    bad("mirror_finalize", "finalize_limits_missing_cpus", {...s.mirror_finalize, limits: {mem_bytes: 1073741824, pids: 512}});
    bad("mirror_finalize", "finalize_override_set", {...s.mirror_finalize, compose: mcompose({override_yml: "x: 1"})});
    bad("mirror_db", "db_both_empty", {...s.mirror_db, dbs: [], resets: []});
    bad("mirror_db", "db_bad_engine", {...s.mirror_db, resets: [{service: "db", engine: "mongodb", user_key: null, password_key: "P"}]});
    bad("mirror_db", "db_too_many_resets", {...s.mirror_db, resets: Array.from({length: 21}, (_, i) => ({service: `db${i}`, engine: "postgresql", user_key: null, password_key: "P"}))});
    bad("mirror_db", "db_missing_final_sha", drop(s.mirror_db, "final_sha256"));
    bad("mirror_db", "db_reset_unknown_key", {...s.mirror_db, resets: [{service: "db", engine: "postgresql", user_key: null, password_key: "P", sql: "drop database"}]});
    bad("mirror_up", "up_volume_with_slash", {...s.mirror_up, volumes: ["a/b"]});
    bad("mirror_up", "up_unknown_key", {...s.mirror_up, extra: 1});
    bad("mirror_check", "check_http_path_query", {...s.mirror_check, http_path: "/x?a=b"});
    bad("mirror_check", "check_http_path_dotdot_chars", {...s.mirror_check, http_path: "/x y"});
    bad("mirror_check", "check_http_path_crlf", {...s.mirror_check, http_path: "/x\r\nHost: evil"});
    bad("mirror_check", "check_http_path_relative", {...s.mirror_check, http_path: "x"});
    bad("mirror_check", "check_wait_9", {...s.mirror_check, wait_s: 9});
    bad("mirror_check", "check_wait_301", {...s.mirror_check, wait_s: 301});
    bad("mirror_check", "check_target_0", {...s.mirror_check, access: {service: "web", target: 0}});
    bad("mirror_check", "check_target_70000", {...s.mirror_check, access: {service: "web", target: 70000}});
    bad("mirror_check", "check_access_unknown_key", {...s.mirror_check, access: {service: "web", target: 80, host: "x"}});
    bad("mirror_probe", "probe_relative_workspace", {v: 1, workspace: "srv/x"});
    bad("mirror_probe", "probe_missing_workspace", {v: 1});
    bad("mirror_probe", "probe_unknown_key", {...s.mirror_probe, x: 1});
    bad("mirror_wipe", "wipe_unknown_key", {...s.mirror_wipe, extra: true});
    bad("mirror_wipe", "wipe_host_role_production", {...s.mirror_wipe, host_role: "production"});
    bad("mirror_stop", "stop_unknown_key", {...s.mirror_stop, extra: true});
    bad("mirror_stop", "stop_host_role_production", {...s.mirror_stop, host_role: "production"});
    // ---- W24 mirror_route + finalize seed_from ----
    out.push({type: "mirror_route", name: "mirror_route_remove_ok", payload: {...s.mirror_route, action: "remove"}, schema_valid: true, agent: "ok"});
    out.push({type: "mirror_route", name: "mirror_route_switch_no_http_path_ok", payload: {...s.mirror_route, http_path: null}, schema_valid: true, agent: "ok"});
    bad("mirror_route", "route_port_out_of_range_low", {...s.mirror_route, route_port: 40999});
    bad("mirror_route", "route_port_out_of_range_high", {...s.mirror_route, route_port: 42000});
    bad("mirror_route", "route_unknown_field", {...s.mirror_route, extra: 1});
    bad("mirror_route", "route_bad_action", {...s.mirror_route, action: "restart"});
    bad("mirror_route", "route_mirror_id_not_uuid", {...s.mirror_route, mirror_id: "not-a-uuid"});
    bad("mirror_route", "route_service_with_space", {...s.mirror_route, service: "a b"});
    bad("mirror_route", "route_target_zero", {...s.mirror_route, target: 0});
    bad("mirror_route", "route_http_path_traversal_chars", {...s.mirror_route, http_path: "/a b"});
    bad("mirror_route", "route_host_role_production", {...s.mirror_route, host_role: "production"});
    bad("mirror_route", "route_missing_action", drop(s.mirror_route, "action"));
    out.push({type: "mirror_finalize", name: "finalize_seed_from_ok", payload: {...s.mirror_finalize, seed_from: {revision_id: "77777777-7777-4777-8777-777777777777", workspace: `${MIRROR_ROOT}/pbm-demo-r0`}}, schema_valid: true, agent: "ok"});
    bad("mirror_finalize", "finalize_seed_from_unknown_field", {...s.mirror_finalize, seed_from: {revision_id: "77777777-7777-4777-8777-777777777777", workspace: `${MIRROR_ROOT}/pbm-demo-r0`, extra: 1}});
    bad("mirror_finalize", "finalize_seed_from_relative_workspace", {...s.mirror_finalize, seed_from: {revision_id: "77777777-7777-4777-8777-777777777777", workspace: "pbm-demo-r0"}});
    bad("mirror_finalize", "finalize_seed_from_bad_revision", {...s.mirror_finalize, seed_from: {revision_id: "x", workspace: `${MIRROR_ROOT}/pbm-demo-r0`}});
    return out;
}

/** W22a: header table. The agent parses the header of every mirror task; `valid` is its verdict on a runner whose env says FORK_HOST_ROLE=runner. */
function mirrorHeaderCases(): {name: string; header: unknown; valid: boolean}[] {
    const h = (name: string, header: unknown, valid = false) => ({name, header, valid});
    return [
        h("ok", mheader(), true),
        h("host_role_production", mheader({host_role: "production"})), h("host_role_test", mheader({host_role: "test"})),
        h("purpose_restore", mheader({purpose: "restore"})), h("purpose_test_restore", mheader({purpose: "test_restore"})),
        h("mode_selective", mheader({mode: "selective"})), h("mode_existing", mheader({mode: "existing_stack"})),
        h("approvals_production_target", mheader({approvals: ["production_target"]})), h("approvals_destructive", mheader({approvals: ["destructive_replace"]})),
        h("project_not_pbm", mheader({project: "demo"})), h("project_too_long", mheader({project: `pbm-${"a".repeat(60)}`})),
        h("workspace_relative", mheader({workspace: "srv/x/pbm-demo-r1"})), h("workspace_dollar", mheader({workspace: `${MIRROR_ROOT}/$HOME/pbm-demo-r1`})),
        h("restore_id_not_uuid", mheader({restore_id: "x"})), h("plan_hash_short", mheader({plan_hash: "abc"})), h("version_2", mheader({v: 2})),
    ];
}

/** W21: shared forged-input corpus of the `runner_probe` payload. The TS schema and the Rust `validate()` must AGREE on every row (`valid`). */
function runnerPayloadCases(): {name: string; payload: unknown; valid: boolean}[] {
    const ok = samples.runner_probe;
    const t = (o: Record<string, unknown>) => ({id: "t01", kind: "tcp", host: "10.20.30.40", port: 25, ...o});
    const withTargets = (targets: unknown[]) => ({...ok, targets});
    const many = (n: number) => Array.from({length: n}, (_, i) => t({id: `t${String(i).padStart(2, "0")}`}));
    const c = (name: string, payload: unknown, valid = false) => ({name, payload, valid});
    return [
        c("valid_full", ok, true),
        c("valid_ipv6_tcp", withTargets([t({host: "2001:db8::1"})]), true),
        c("valid_32_targets", withTargets(many(32)), true),
        c("valid_timeout_min", {...ok, timeout_ms: 500}, true),
        c("valid_timeout_max", {...ok, timeout_ms: 5000}, true),
        c("host_semicolon", withTargets([t({host: "1.2.3.4;id"})])),
        c("host_command_substitution", withTargets([t({host: "$(id)"})])),
        c("host_newline", withTargets([t({host: "1.2.3.4\n5.6.7.8"})])),
        c("hostname_uppercase", withTargets([{id: "t01", kind: "dns_name", host: "Example.com"}])),
        c("hostname_trailing_dot", withTargets([{id: "t01", kind: "dns_name", host: "example.com."}])),
        c("hostname_single_label", withTargets([{id: "t01", kind: "dns_name", host: "localhost"}])),
        c("hostname_underscore", withTargets([{id: "t01", kind: "dns_name", host: "a_b.example.com"}])),
        c("ip_for_dns_name", withTargets([{id: "t01", kind: "dns_name", host: "10.0.0.1"}])),
        c("hostname_for_tcp", withTargets([t({host: "example.com"})])),
        c("tcp_port_zero", withTargets([t({port: 0})])),
        c("tcp_port_65536", withTargets([t({port: 65536})])),
        c("tcp_port_missing", withTargets([{id: "t01", kind: "tcp", host: "10.20.30.40"}])),
        c("dns_name_with_port", withTargets([{id: "t01", kind: "dns_name", host: "example.com", port: 53}])),
        c("loopback_v4", withTargets([t({host: "127.0.0.1"})])),
        c("unspecified_v4", withTargets([t({host: "0.0.0.0"})])),
        c("link_local_v4", withTargets([t({host: "169.254.169.254"})])),
        c("multicast_v4", withTargets([t({host: "224.0.0.1"})])),
        c("loopback_v6", withTargets([t({host: "::1"})])),
        c("link_local_v6", withTargets([t({host: "fe80::1"})])),
        c("mapped_v6", withTargets([t({host: "::ffff:10.0.0.1"})])),
        c("duplicate_id", withTargets([t({id: "t01"}), t({id: "t01", port: 26})])),
        c("id_uppercase", withTargets([t({id: "T01"})])),
        c("id_too_long", withTargets([t({id: "abcdefghi"})])),
        c("too_many_targets", withTargets(many(33))),
        c("no_targets", withTargets([])),
        c("timeout_499", {...ok, timeout_ms: 499}),
        c("timeout_5001", {...ok, timeout_ms: 5001}),
        c("unknown_top_field", {...ok, extra: 1}),
        c("unknown_target_field", withTargets([t({extra: 1})])),
        c("version_2", {...ok, v: 2}),
        c("probe_id_not_uuid", {...ok, probe_id: "nope"}),
        c("sha_not_hex64", {...ok, targets_sha256: "abc"}),
        c("kind_unknown", withTargets([t({kind: "udp"})])),
    ];
}

function buildVectors() {
    const k = testKeypair(), other = testKeypair();
    const taskKey = randomBytes(32);
    const own = ["channel.v1", "noop.v1", "plaintext-hash.v1", "channel-maint.v1", "restore.target.v1", "compose.render.v1", "test-restore.v1", SETTLE_PROBE_CAPABILITY, HOST_FACTS_CAPABILITY];
    let n = 100;
    const mk = (type: string, o: Partial<Envelope> & {omitTarget?: boolean} = {}, plaintext = Buffer.from(JSON.stringify(samples[type as keyof typeof samples] ?? {}))) => {
        const {omitTarget, ...rest} = o;
        const seq = n++;
        const task_id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
        const e: Envelope = {v: 1, task_id, agent_id: AGENT, enroll_id: ENROLL, type, seq, issued_at: NOW - 5, not_after: NOW + 600, nonce: randomBytes(16).toString("base64url"), payload_sha256: payloadSha256(plaintext),
            requires: [...((TASK_REQUIRES as Record<string, readonly string[]>)[type] ?? [])], kid: k.kid, ...(omitTarget ? {} : {target_agent_id: AGENT}), ...rest};
        const text = canonicalJson({...e, requires: [...e.requires].sort()});
        const signature = rsaSign("sha256", Buffer.from(SIGN_DOMAIN + text), createPrivateKey(k.privateKey)).toString("base64");
        return {envelope: text, signature, payload_enc: encryptPayload(taskKey, {taskId: task_id, agentId: AGENT, type}, plaintext), payload_plain: plaintext.toString("utf8")};
    };
    const cases: {name: string; envelope: string; signature: string; payload_enc: string; payload_plain: string; expect: string}[] = [];
    for (const type of RESTORE_TASK_TYPES) cases.push({name: `${type}_targeted_ok`, expect: "ok", ...mk(type)});
    cases.push({name: "restore_probe_without_target", expect: "target_mismatch", ...mk("restore_probe", {omitTarget: true})});
    cases.push({name: "restore_stage_without_target", expect: "target_mismatch", ...mk("restore_stage", {omitTarget: true})});
    cases.push({name: "restore_stage_targeted_at_another_agent", expect: "target_mismatch", ...mk("restore_stage", {target_agent_id: OTHER_AGENT})});
    cases.push({name: "restore_apply_without_target", expect: "target_mismatch", ...mk("restore_apply", {omitTarget: true})});
    cases.push({name: "restore_cleanup_without_target", expect: "target_mismatch", ...mk("restore_cleanup", {omitTarget: true})});
    for (const type of COMPOSE_TASK_TYPES) cases.push({name: `${type}_targeted_ok`, expect: "ok", ...mk(type)});
    cases.push({name: "compose_up_without_target", expect: "target_mismatch", ...mk("compose_up", {omitTarget: true})});
    cases.push({name: "compose_render_without_target", expect: "target_mismatch", ...mk("compose_render", {omitTarget: true})});
    cases.push({name: "compose_up_targeted_at_another_agent", expect: "target_mismatch", ...mk("compose_up", {target_agent_id: OTHER_AGENT})});
    cases.push({name: "restore_verify_targeted_ok", expect: "ok", ...mk("restore_verify")});
    cases.push({name: "restore_verify_without_target", expect: "target_mismatch", ...mk("restore_verify", {omitTarget: true})});
    cases.push({name: "restore_settle_probe_targeted_ok", expect: "ok", ...mk("restore_settle_probe")});
    cases.push({name: "restore_settle_probe_without_target", expect: "target_mismatch", ...mk("restore_settle_probe", {omitTarget: true})});
    cases.push({name: "restore_settle_probe_targeted_at_another_agent", expect: "target_mismatch", ...mk("restore_settle_probe", {target_agent_id: OTHER_AGENT})});
    cases.push({name: "restore_host_facts_targeted_ok", expect: "ok", ...mk("restore_host_facts")});
    cases.push({name: "restore_host_facts_without_target", expect: "target_mismatch", ...mk("restore_host_facts", {omitTarget: true})});
    cases.push({name: "restore_host_facts_targeted_at_another_agent", expect: "target_mismatch", ...mk("restore_host_facts", {target_agent_id: OTHER_AGENT})});
    cases.push({name: "compose_down_unknown_type", expect: "unsupported_type", ...mk("compose_down", {requires: ["compose.render.v1"], target_agent_id: AGENT}, Buffer.from("{}"))});

    // ---- W21 role gating (ADR-008 DD-3): an agent's role comes from its reported capabilities ----
    cases.push({name: "runner_probe_on_non_runner", expect: "role_forbidden", ...mk("runner_probe")});
    const runnerCases = [
        {name: "runner_probe_ok", expect: "ok", ...mk("runner_probe")},
        {name: "runner_probe_without_target", expect: "target_mismatch", ...mk("runner_probe", {omitTarget: true})},
        {name: "noop_on_runner", expect: "ok", ...mk("noop", {}, Buffer.from('{"echo":"hi"}'))},
        {name: "pin_add_on_runner", expect: "ok", ...mk("pin_add", {}, Buffer.from("{}"))},
        {name: "restore_probe_on_runner", expect: "role_forbidden", ...mk("restore_probe")},
        {name: "restore_stage_on_runner", expect: "role_forbidden", ...mk("restore_stage")},
        {name: "compose_up_on_runner", expect: "role_forbidden", ...mk("compose_up")},
        {name: "restore_settle_probe_on_runner", expect: "role_forbidden", ...mk("restore_settle_probe")},
        {name: "restore_host_facts_on_runner", expect: "role_forbidden", ...mk("restore_host_facts")},
        {name: "quiesce_on_runner", expect: "role_forbidden", ...mk("quiesce", {}, Buffer.from("{}"))},
        {name: "restore_verify_on_runner", expect: "role_forbidden", ...mk("restore_verify")},
        {name: "unknown_type_on_runner_is_unsupported", expect: "unsupported_type", ...mk("compose_down", {requires: ["compose.render.v1"], target_agent_id: AGENT}, Buffer.from("{}"))},
    ];

    // ---- W22a mirror role gating (plan-W22a §3.3): mirror tasks need runner.v1 AND mirror.v1; restore tasks never run on a runner ----
    for (const type of ["mirror_probe", "mirror_stage", "mirror_finalize", "mirror_wipe", "mirror_stop", "mirror_route"] as const) cases.push({name: `${type}_on_non_runner`, expect: "role_forbidden", ...mk(type)});
    const mirrorRunnerCases = [
        ...MIRROR_TASK_TYPES.map((type) => ({name: `${type}_ok`, expect: "ok", ...mk(type)})),
        {name: "mirror_stage_without_target", expect: "target_mismatch", ...mk("mirror_stage", {omitTarget: true})},
        {name: "mirror_stage_targeted_at_another_agent", expect: "target_mismatch", ...mk("mirror_stage", {target_agent_id: OTHER_AGENT})},
        {name: "runner_probe_still_ok", expect: "ok", ...mk("runner_probe")},
        {name: "restore_stage_on_mirror_runner", expect: "role_forbidden", ...mk("restore_stage")},
        {name: "compose_render_on_mirror_runner", expect: "role_forbidden", ...mk("compose_render")},
        {name: "restore_verify_on_mirror_runner", expect: "role_forbidden", ...mk("restore_verify")},
    ];
    // a runner WITHOUT mirror.v1 (no valid FORK_MIRROR_ROOT) is still a runner (role ok) but cannot run mirror tasks
    const mirrorNoCapCases = [{name: "mirror_stage_on_runner_without_mirror_cap", expect: "capability_missing", ...mk("mirror_stage")}, {name: "runner_probe_on_runner_without_mirror_cap", expect: "ok", ...mk("runner_probe")}];

    // ---- manifest cases (RSA PKCS#1 v1.5 / SHA-256 over the RAW bytes, no domain prefix) ----
    const art = {sourceName: "volume_app_data", engine: "docker-volume", archiveKind: "archive_enc", dumpFormat: null, archiveFormatVersion: 1, encrypted: true, channelId: null, channelKind: "s3", pathOrSnapshotId: "backups/a/vol.tar.gz.enc", generatedId: "g1",
        sizeBytes: 1200, ciphertextSha256: HEX("c"), plaintextSha256: HEX("d"), plaintextSize: 1000, required: true};
    const db = {...art, sourceName: "db_db", engine: "postgresql", dumpFormat: "pg_custom" as const, pathOrSnapshotId: "backups/a/db.tar.gz.enc", generatedId: "g2", plaintextSha256: HEX("e"), plaintextSize: 2000};
    const base = buildManifest({id: RP, stackId: STACK, stackName: "app", sequence: 7, createdAt: new Date("2026-11-07T10:00:00Z"), finalizedAt: new Date("2026-11-07T10:05:00Z"), consistencyLevel: "mixed", inventoryVersion: 1, inventoryHash: HEX("f"), requiredArtifactCount: 2},
        [art, db], null, {kid: k.kid, signedAt: new Date("2026-11-07T10:10:00Z"), verifiedAt: new Date("2026-11-07T10:09:00Z")});
    const good = signManifest(base, k.privateKey);
    const sha = (j: string) => nodeCrypto.createHash("sha256").update(j).digest("hex") as string;
    const mcase = (name: string, json: string, sigB64: string, expect: string, o: {rp_id?: string; sequence?: number; manifest_sha256?: string; min_sequence?: number} = {}) =>
        ({name, json, sig_b64: sigB64, expect, rp_id: o.rp_id ?? RP, stack_id: STACK, sequence: o.sequence ?? 7, manifest_sha256: o.manifest_sha256 ?? sha(json), ...(o.min_sequence !== undefined ? {min_sequence: o.min_sequence} : {})});
    const sig = (json: string, key = k) => rsaSign("sha256", Buffer.from(json, "utf8"), createPrivateKey(key.privateKey)).toString("base64");
    const gsig = good.sig.toString("base64");
    const foreign = signManifest({...base, kid: other.kid}, other.privateKey);
    const otherRp = signManifest({...base, rp: {...base.rp, id: OTHER_RP}}, k.privateKey);
    const tampered = good.json.replace('"stack_name":"app"', '"stack_name":"apq"');
    const extraField = canonicalJson({...base, surprise: 1});
    // W17b: a recovery point taken with the app paused carries consistency_level "stopped" (manifest_version stays 1): the agent's verifier must accept it as the same kind of document
    const stopped = signManifest(buildManifest({id: RP, stackId: STACK, stackName: "app", sequence: 7, createdAt: new Date("2026-11-07T10:00:00Z"), finalizedAt: new Date("2026-11-07T10:05:00Z"), consistencyLevel: "stopped", inventoryVersion: 1, inventoryHash: HEX("f"), requiredArtifactCount: 2},
        [art, db], null, {kid: k.kid, signedAt: new Date("2026-11-07T10:10:00Z"), verifiedAt: new Date("2026-11-07T10:09:00Z")}), k.privateKey);
    const manifests = [
        mcase("valid", good.json, gsig, "ok"),
        mcase("valid_consistency_stopped", stopped.json, stopped.sig.toString("base64"), "ok"),
        mcase("wrong_kid_not_pinned", foreign.json, foreign.sig.toString("base64"), "manifest_unknown_kid"),
        mcase("tampered_byte", tampered, gsig, "manifest_signature"),
        mcase("signature_of_other_bytes", good.json, sig(foreign.json), "manifest_signature"),
        mcase("other_rp_id_valid_signature", otherRp.json, otherRp.sig.toString("base64"), "manifest_mismatch"),
        mcase("sequence_below_min", good.json, gsig, "manifest_mismatch", {min_sequence: 8}),
        mcase("sequence_equal_to_min_is_ok", good.json, gsig, "ok", {min_sequence: 7}),
        mcase("sha_differs_from_payload", good.json, gsig, "manifest_mismatch", {manifest_sha256: HEX("0")}),
        mcase("header_sequence_differs", good.json, gsig, "manifest_mismatch", {sequence: 6}),
        mcase("extra_field_signed", extraField, sig(extraField), "manifest_invalid"),
        mcase("not_json", "not json", sig("not json"), "manifest_invalid"),
    ];
    // ---- stage world: a manifest whose artifact hashes are the REAL stock-agent fixtures (scripts/fork/recover/fixtures) so the agent can stage them end to end ----
    const fx = JSON.parse(readFileSync(path.join(process.cwd(), "scripts/fork/recover/fixtures/fixtures.json"), "utf8")) as {fixtures: {name: string; plaintext_sha256: string; plaintext_size: number; ciphertext_sha256: string; ciphertext_size: number}[]};
    const fxOf = (n: string) => fx.fixtures.find((f) => f.name === n)!;
    const vol = fxOf("lab-volume"), pg = fxOf("lab-postgres");
    const real = (name: string, engine: string, f: typeof vol, dump: "pg_custom" | null) => ({...art, sourceName: name, engine, dumpFormat: dump, pathOrSnapshotId: `backups/lab/${name}.tar.gz.enc`, generatedId: name, sizeBytes: f.ciphertext_size - 0, ciphertextSha256: f.ciphertext_sha256, plaintextSha256: f.plaintext_sha256, plaintextSize: f.plaintext_size});
    const sw = signManifest(buildManifest({id: RP, stackId: STACK, stackName: "app", sequence: 7, createdAt: new Date("2026-11-07T10:00:00Z"), finalizedAt: new Date("2026-11-07T10:05:00Z"), consistencyLevel: "mixed", inventoryVersion: 1, inventoryHash: HEX("f"), requiredArtifactCount: 2},
        [real("volume_lab", "docker-volume", vol, null), real("db_lab", "postgresql", pg, "pg_custom")], null, {kid: k.kid, signedAt: new Date("2026-11-07T10:10:00Z"), verifiedAt: new Date("2026-11-07T10:09:00Z")}), k.privateKey);
    const stage_world = {json: sw.json, sig_b64: sw.sig.toString("base64"), sha256: sha(sw.json), rp_id: RP, stack_id: STACK, sequence: 7, volume_index: 0, db_index: 1};
    return {note: "TEST-ONLY keys and data. Generated by dashboard src/fork/__tests__/unit/w17-restore-task-vectors.test.ts (W17_VECTORS_OUT=…). The Rust agent decides exactly like this.",
        now: NOW, agent_id: AGENT, enroll_id: ENROLL, own_capabilities: own, pins: [{kid: k.kid, pem: k.publicKey}], task_key_b64: taskKey.toString("base64"),
        ids: {stack_id: STACK, rp_id: RP, restore_id: RESTORE, plan_id: PLAN},
        codes: [...RESTORE_REASONS, ...MIRROR_AGENT_CODES], types: Object.fromEntries([...ALL_TYPES, ...QUIESCE_TASK_TYPES, ...RUNNER_TASK_TYPES, ...MIRROR_TASK_TYPES].map((t) => [t, [...TASK_REQUIRES[t]]])), targeted: [...TARGETED_TASK_TYPES],
        runner: {capabilities: ["channel.v1", "noop.v1", "channel-maint.v1", RUNNER_CAPABILITY], cases: runnerCases, payload_cases: runnerPayloadCases()},
        mirror: {root: MIRROR_ROOT, capabilities: ["channel.v1", "noop.v1", "channel-maint.v1", RUNNER_CAPABILITY, MIRROR_CAPABILITY], cases: mirrorRunnerCases, no_mirror_cap_capabilities: ["channel.v1", "noop.v1", "channel-maint.v1", RUNNER_CAPABILITY],
            no_mirror_cap_cases: mirrorNoCapCases, payload_cases: mirrorPayloadCases(), header_cases: mirrorHeaderCases(), agent_codes: [...MIRROR_AGENT_CODES]},
        cases, stage_world, payload_cases: payloadCases(), manifest_artifacts: [art, db].map((a) => ({source_name: a.sourceName, plaintext_sha256: a.plaintextSha256, plaintext_size: a.plaintextSize, dump_format: a.dumpFormat})), manifests, manifests_v2: buildManifestV2Vectors()};
}

/**
 * #139 manifest v2 vectors (additive top-level key `manifests_v2`; every other key of the file is untouched). Reader side only: the Rust agent mirrors the
 * TS reader (versions 1 and 2, each strict). A FRESH TEST-ONLY RSA-2048 key signs them; its private half is discarded, only the public PEM is pinned here.
 * Signature = RSA PKCS#1 v1.5 + SHA-256 over the canonical JSON bytes, no domain prefix = `openssl dgst -sha256 -sign key.pem manifest.json`.
 * `expect` uses the same vocabulary as `manifests[]`; every non-ok case is VALIDLY signed (or has a bad signature on purpose), so the verdict is the point under test.
 * Regenerate only this key: `W17_V2_VECTORS_OUT=<agent>/src/fork/tests/restore_vectors.json pnpm exec vitest run --project unit w17-restore-task-vectors`.
 */
function buildManifestV2Vectors() {
    const key = testKeypair(), other = testKeypair();
    const base = buildManifest({id: RP, stackId: STACK, stackName: "app", sequence: 7, createdAt: new Date("2026-11-07T10:00:00Z"), finalizedAt: new Date("2026-11-07T10:05:00Z"), consistencyLevel: "mixed", inventoryVersion: 1, inventoryHash: HEX("f"), requiredArtifactCount: 2},
        [{sourceName: "volume: app_data", engine: "docker-volume", archiveKind: "archive_enc", dumpFormat: null, archiveFormatVersion: 1, encrypted: true, channelId: null, channelKind: "s3", pathOrSnapshotId: "backups/a/vol.tar.gz.enc", generatedId: "g1", sizeBytes: 1200,
            ciphertextSha256: HEX("c"), plaintextSha256: HEX("d"), plaintextSize: 1000, required: true},
         {sourceName: "db: ledger", engine: "sqlite", archiveKind: "archive_enc", dumpFormat: null, archiveFormatVersion: 1, encrypted: true, channelId: null, channelKind: "s3", pathOrSnapshotId: "backups/a/db.tar.gz.enc", generatedId: "g2", sizeBytes: 2200,
            ciphertextSha256: HEX("e"), plaintextSha256: HEX("f"), plaintextSize: 2000, required: true}],
        null, {kid: key.kid, signedAt: new Date("2026-11-07T10:10:00Z"), verifiedAt: new Date("2026-11-07T10:09:00Z")});
    const v2 = v2FromV1(base, {composeSha256: HEX("9")});
    v2.artifacts[0].resource_key = "volume:app_data"; v2.artifacts[0].original_path = null;
    v2.artifacts[1].resource_key = "sqlite:ledger"; v2.artifacts[1].original_path = "/srv/app/data/ledger.db";
    const good = signManifestV2Test(v2, key.privateKey);
    const sha = (j: string) => nodeCrypto.createHash("sha256").update(j).digest("hex") as string;
    const c = (name: string, json: string, sigB64: string, expect: string) => ({name, json, sig_b64: sigB64, expect, rp_id: RP, stack_id: STACK, sequence: 7, manifest_sha256: sha(json)});
    const signed = (name: string, mutate: (d: Record<string, any>) => void, expect: string) => {
        const d = JSON.parse(good.json) as Record<string, any>; mutate(d); const json = canonicalJson(d);
        return c(name, json, signRaw(json, key.privateKey).toString("base64"), expect);
    };
    const nulls = signManifestV2Test(v2FromV1(base, {composeSha256: null, resourceKey: null, originalPath: null}), key.privateKey);
    const foreign = signManifestV2Test({...v2, kid: other.kid}, other.privateKey);
    const v1 = signManifest(base, key.privateKey);
    const cases = [
        c("v2_valid", good.json, good.sig.toString("base64"), "ok"),
        c("v2_valid_all_null", nulls.json, nulls.sig.toString("base64"), "ok"),
        c("v1_still_valid_under_the_v2_pin", v1.json, v1.sig.toString("base64"), "ok"),
        c("v2_tampered_byte", good.json.replace('"original_path":"/srv/app/data/ledger.db"', '"original_path":"/srv/app/data/ledger.dc"'), good.sig.toString("base64"), "manifest_signature"),
        c("v2_wrong_kid_not_pinned", foreign.json, foreign.sig.toString("base64"), "manifest_unknown_kid"),
        signed("v2_missing_compose_sha256", (d) => { delete d.compose_sha256; }, "manifest_invalid"),
        signed("v2_missing_resource_key", (d) => { delete d.artifacts[0].resource_key; }, "manifest_invalid"),
        signed("v2_missing_original_path", (d) => { delete d.artifacts[1].original_path; }, "manifest_invalid"),
        signed("v2_compose_sha256_bad_hex", (d) => { d.compose_sha256 = "G".repeat(64); }, "manifest_invalid"),
        signed("v2_compose_sha256_uppercase", (d) => { d.compose_sha256 = "A".repeat(64); }, "manifest_invalid"),
        signed("v2_resource_key_empty", (d) => { d.artifacts[0].resource_key = ""; }, "manifest_invalid"),
        signed("v2_resource_key_too_long", (d) => { d.artifacts[0].resource_key = "k".repeat(257); }, "manifest_invalid"),
        signed("v2_original_path_too_long", (d) => { d.artifacts[1].original_path = "p".repeat(1025); }, "manifest_invalid"),
        signed("v2_wrong_type_original_path", (d) => { d.artifacts[1].original_path = 5; }, "manifest_invalid"),
        signed("v2_extra_top_level_key", (d) => { d.surprise = 1; }, "manifest_invalid"),
        signed("v2_extra_artifact_key", (d) => { d.artifacts[0].surprise = 1; }, "manifest_invalid"),
        signed("v1_with_compose_sha256", (d) => { d.manifest_version = 1; for (const a of d.artifacts) { delete a.resource_key; delete a.original_path; } }, "manifest_invalid"),
        signed("v1_with_resource_key", (d) => { d.manifest_version = 1; delete d.compose_sha256; for (const a of d.artifacts) delete a.original_path; }, "manifest_invalid"),
        signed("v1_with_original_path", (d) => { d.manifest_version = 1; delete d.compose_sha256; for (const a of d.artifacts) delete a.resource_key; }, "manifest_invalid"),
        signed("version_3", (d) => { d.manifest_version = 3; }, "manifest_invalid"),
        signed("version_0", (d) => { d.manifest_version = 0; }, "manifest_invalid"),
        signed("version_string_2", (d) => { d.manifest_version = "2"; }, "manifest_invalid"),
    ];
    return {
        note: "TEST-ONLY. Manifest v2 (reader side, #139): v1 + top-level compose_sha256 + per-artifact resource_key/original_path (all required, nullable). Signed by a throw-away RSA-2048 key (private half discarded): RSA PKCS#1 v1.5 + SHA-256 over the canonical JSON bytes (= `openssl dgst -sha256 -sign`). Pin = `pin`. Generated by w17-restore-task-vectors.test.ts (buildManifestV2Vectors).",
        pin: {kid: key.kid, pem: key.publicKey}, cases,
    };
}
const VECTORS = path.join(process.cwd(), "src/fork/__tests__/fixtures/restore-task-vectors.json");

describe("W17-i cross-language vectors", () => {
    if (process.env.W17_VECTORS_OUT) {
        it("writes fresh vectors (generator mode)", () => { const j = JSON.stringify(buildVectors(), null, 2) + "\n"; writeFileSync(process.env.W17_VECTORS_OUT!, j); writeFileSync(VECTORS, j); });
    }
    if (process.env.W17_V2_VECTORS_OUT) {
        // rewrites ONLY `manifests_v2` (every other key keeps its bytes); also writes the merged file to the agent's copy
        it("writes fresh manifest v2 vectors (generator mode, additive)", () => {
            const cur = JSON.parse(readFileSync(VECTORS, "utf8")) as Record<string, unknown>;
            cur.manifests_v2 = buildManifestV2Vectors();
            const j = JSON.stringify(cur, null, 2) + "\n"; writeFileSync(VECTORS, j); writeFileSync(process.env.W17_V2_VECTORS_OUT!, j);
        });
    }
    const load = () => JSON.parse(readFileSync(VECTORS, "utf8")) as ReturnType<typeof buildVectors>;
    it("envelope cases verify under the TS reference verifier (signatures are valid; target rules are agent-side)", () => {
        const v = load();
        expect(v.cases.length).toBeGreaterThanOrEqual(10);
        for (const c of v.cases) expect(verifyEnvelope(c.envelope, c.signature, v.pins).ok, c.name).toBe(true);
    });
    it("payload cases: the TS schema accepts exactly the schema_valid ones", () => {
        const v = load();
        for (const c of v.payload_cases) expect(validatePayload(c.type as never, c.payload as Record<string, unknown>) === null, c.name).toBe(c.schema_valid);
        expect(v.payload_cases.filter((c) => c.agent === "ok")).toHaveLength(ALL_TYPES.length + 3); // #141: + the three host-facts boundary rows (empty, 64 x 512 bytes, digest reference)
    });
    it("manifest cases: the TS reference verifier accepts only the valid ones", () => {
        const v = load();
        const anchors = [{kid: v.pins[0].kid, publicKeyPem: v.pins[0].pem}];
        for (const c of v.manifests) {
            const r = verifyManifestBundle({json: c.json, sig: Buffer.from(c.sig_b64, "base64")}, anchors, {stackId: c.stack_id, rpId: c.rp_id, sequence: c.sequence, ...(c.min_sequence !== undefined ? {minSequence: c.min_sequence} : {})});
            const shaOk = c.manifest_sha256 === nodeCrypto.createHash("sha256").update(c.json).digest("hex");
            expect(r.ok && shaOk, c.name).toBe(c.expect === "ok");
        }
    });
    it("#139 manifests_v2: the TS reader accepts exactly the ok cases (v1 and v2); every other case carries its recorded verdict class", () => {
        const v = load().manifests_v2;
        expect(v.cases.length).toBeGreaterThanOrEqual(20);
        const anchors = [{kid: v.pin.kid, publicKeyPem: v.pin.pem}];
        const CODE: Record<string, string> = {bad_signature: "manifest_signature", unknown_kid: "manifest_unknown_kid", bad_schema: "manifest_invalid", bad_format: "manifest_invalid", not_canonical: "manifest_invalid"};
        for (const c of v.cases) {
            const r = verifyManifestBundle({json: c.json, sig: Buffer.from(c.sig_b64, "base64")}, anchors, {stackId: c.stack_id, rpId: c.rp_id, sequence: c.sequence});
            expect(r.ok ? "ok" : CODE[r.code], c.name).toBe(c.expect);
            expect(c.manifest_sha256, c.name).toBe(nodeCrypto.createHash("sha256").update(c.json).digest("hex"));
        }
        expect(v.cases.filter((c) => c.expect === "ok").map((c) => c.name)).toEqual(["v2_valid", "v2_valid_all_null", "v1_still_valid_under_the_v2_pin"]);
        // the v2 ok cases really are version 2 (and the v1 control really is version 1)
        const ver = (n: string) => JSON.parse(v.cases.find((c) => c.name === n)!.json).manifest_version;
        expect([ver("v2_valid"), ver("v2_valid_all_null"), ver("v1_still_valid_under_the_v2_pin")]).toEqual([2, 2, 1]);
        // test-only key: the pin differs from the one the other vectors use
        expect(v.pin.kid).not.toBe(load().pins[0].kid);
    });
    it("stage_world: the manifest verifies and its hashes are the committed stock-agent fixtures", () => {
        const v = load();
        const r = verifyManifestBundle({json: v.stage_world.json, sig: Buffer.from(v.stage_world.sig_b64, "base64")}, [{kid: v.pins[0].kid, publicKeyPem: v.pins[0].pem}], {stackId: v.stage_world.stack_id, rpId: v.stage_world.rp_id, sequence: 7});
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.manifest.artifacts.map((a) => a.plaintext_sha256)).toEqual(JSON.parse(readFileSync(path.join(process.cwd(), "scripts/fork/recover/fixtures/fixtures.json"), "utf8")).fixtures.map((f: {plaintext_sha256: string}) => f.plaintext_sha256).reverse());
    });
    it("runner envelopes verify under the TS reference verifier; the runner capability set is exactly the four runner capabilities", () => {
        const v = load();
        expect(v.runner.capabilities).toEqual(["channel.v1", "noop.v1", "channel-maint.v1", "runner.v1"]);
        for (const c of v.runner.cases) expect(verifyEnvelope(c.envelope, c.signature, v.pins).ok, c.name).toBe(true);
    });
    it("runner payload cases: the TS schema accepts exactly the valid ones (the Rust validate() asserts the same rows)", () => {
        const v = load();
        expect(v.runner.payload_cases.length).toBeGreaterThanOrEqual(35);
        for (const c of v.runner.payload_cases) expect(RunnerProbePayload.safeParse(c.payload).success, c.name).toBe(c.valid);
    });
    it("W22a mirror envelopes verify under the TS reference verifier; the mirror runner capability set is the runner set + mirror.v1", () => {
        const v = load();
        expect(v.mirror.capabilities).toEqual(["channel.v1", "noop.v1", "channel-maint.v1", "runner.v1", "mirror.v1"]);
        expect(v.mirror.cases.filter((c) => c.expect === "ok").length).toBe(MIRROR_TASK_TYPES.length + 1);
        for (const c of [...v.mirror.cases, ...v.mirror.no_mirror_cap_cases]) expect(verifyEnvelope(c.envelope, c.signature, v.pins).ok, c.name).toBe(true);
    });
    it("W22a mirror payload cases: the TS schema accepts exactly the schema_valid ones; at least 30 forged rows; every type has a valid row", () => {
        const v = load();
        for (const c of v.mirror.payload_cases) expect(validatePayload(c.type as never, c.payload as Record<string, unknown>) === null, c.name).toBe(c.schema_valid);
        expect(v.mirror.payload_cases.filter((c) => c.agent !== "ok").length).toBeGreaterThanOrEqual(30);
        for (const t of MIRROR_TASK_TYPES) expect(v.mirror.payload_cases.some((c) => c.type === t && c.agent === "ok"), t).toBe(true);
    });
    it("W22a mirror header table: the TS MirrorHeader schema agrees with every row", () => {
        const v = load();
        for (const c of v.mirror.header_cases) expect(MirrorHeader.safeParse(c.header).success, c.name).toBe(c.valid);
    });
    it("codes and types in the vectors equal the dashboard's lists", () => {
        const v = load();
        expect(v.codes).toEqual([...RESTORE_REASONS, ...MIRROR_AGENT_CODES]);
        expect(Object.keys(v.types).sort()).toEqual([...ALL_TYPES, ...QUIESCE_TASK_TYPES, ...RUNNER_TASK_TYPES, ...MIRROR_TASK_TYPES].sort()); // W17b: the agent compares this key set with its `TARGETED` list
        expect(v.targeted).toEqual([...RESTORE_TASK_TYPES, ...COMPOSE_TASK_TYPES, ...QUIESCE_TASK_TYPES, ...TEST_RESTORE_TASK_TYPES, ...SETTLE_TASK_TYPES, ...HOST_FACTS_TASK_TYPES, ...RUNNER_TASK_TYPES, ...MIRROR_TASK_TYPES]);
        // #141: host facts with its exact signed requires, targeted, reported by the vectors' own agent, refused on a runner; every forged payload is payload_invalid on the agent
        expect(v.types.restore_host_facts).toEqual(["restore.target.v1", "restore.host-facts.v1"]);
        expect(v.targeted).toContain("restore_host_facts");
        expect(v.own_capabilities).toContain("restore.host-facts.v1");
        expect(v.cases.filter((c) => c.name.startsWith("restore_host_facts")).map((c) => [c.name, c.expect])).toEqual([["restore_host_facts_targeted_ok", "ok"], ["restore_host_facts_without_target", "target_mismatch"], ["restore_host_facts_targeted_at_another_agent", "target_mismatch"]]);
        expect(v.runner.cases.find((c) => c.name === "restore_host_facts_on_runner")?.expect).toBe("role_forbidden");
        const hf = v.payload_cases.filter((c) => c.type === "restore_host_facts");
        expect(hf.filter((c) => !c.schema_valid).length).toBeGreaterThanOrEqual(19);
        expect(hf.filter((c) => !c.schema_valid).every((c) => c.agent === "payload_invalid")).toBe(true);
        // #149: the settle probe is in the shared vectors with its exact signed requires, it is targeted, and the vectors' own agent reports its capability
        expect(v.types.restore_settle_probe).toEqual(["restore.target.v1", "compose.render.v1", "restore.settle-probe.v1"]);
        expect(v.targeted).toContain("restore_settle_probe");
        expect(v.own_capabilities).toContain("restore.settle-probe.v1");
        expect(v.cases.filter((c) => c.name.startsWith("restore_settle_probe")).map((c) => [c.name, c.expect])).toEqual([["restore_settle_probe_targeted_ok", "ok"], ["restore_settle_probe_without_target", "target_mismatch"], ["restore_settle_probe_targeted_at_another_agent", "target_mismatch"]]);
        expect(v.runner.cases.find((c) => c.name === "restore_settle_probe_on_runner")?.expect).toBe("role_forbidden");
        expect(v.payload_cases.filter((c) => c.type === "restore_settle_probe").length).toBeGreaterThanOrEqual(13);
        expect(v.codes).toHaveLength(56); // 34 + the 11 W17b quiesce codes + the 2 W-TR codes + the 9 W22a mirror codes (appended, agent order)
    });
});
