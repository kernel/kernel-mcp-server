import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { VaultItem } from "@onkernel/sdk/resources/vaults/items";
import type { McpDependencies } from "@/lib/mcp/dependencies";
import { projectForOperation } from "@/lib/mcp/project-selection";
import { errorResponse } from "@/lib/mcp/responses";
import {
  throwVaultError,
  vaultItemResponse,
  isPublicCredentialField,
} from "@/lib/mcp/vault-responses";
import {
  vaultItemSchema,
  vaultKeySchema,
  vaultToolInput,
} from "@/lib/mcp/vault-schemas";

const text = () =>
  z.string().refine((value) => Buffer.byteLength(value, "utf8") <= 16384);
const credentialDomain = z
  .string()
  .max(253)
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i,
  );
const fieldName = () => z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const fieldLabel = () =>
  z
    .string()
    .min(1)
    .refine((label) => label === label.trim())
    .refine((label) => Buffer.byteLength(label, "utf8") <= 128)
    .refine((label) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label));
const credentialFieldType = z
  .enum(["text", "email", "password", "totp", "passkey"])
  .describe(
    'text, email, password, and totp have collection form inputs; passkey does not. direct totp values are nonempty canonical base32 seeds (rfc 4648, case-insensitive, optional padding), not setup links or codes. passkeys are not selector-filled; when advertised, use manage_vault_items action "invoke" with operation "arm_passkey" to sign in or operation "register_passkey" to create one.',
  );
const fieldDefinitionShape = {
  name: fieldName().describe(
    "stable field name used for updates and browser fills.",
  ),
  label: fieldLabel()
    .optional()
    .describe(
      "optional non-secret display text for users. must be nonempty, have no leading or trailing whitespace, be at most 128 utf-8 bytes, and contain no control, formatting, or line-separator characters. the form falls back to name. labels never affect updates or browser fills.",
    ),
  type: credentialFieldType,
  required: z.boolean().optional(),
  sensitive: z
    .boolean()
    .optional()
    .describe(
      "explicitly false for ordinary usernames/emails. password, totp, and passkey fields must be true; omission defaults to true.",
    ),
};
const validFieldSensitivity = (field: {
  type: z.infer<typeof credentialFieldType>;
  sensitive?: boolean;
}) =>
  !(
    ["password", "totp", "passkey"].includes(field.type) &&
    field.sensitive === false
  );
const definitionInput = z
  .object(fieldDefinitionShape)
  .strict()
  .refine(validFieldSensitivity);
const definition = z
  .object({
    ...fieldDefinitionShape,
    value: text()
      .optional()
      .describe(
        "optional initial value matching the declared type. omit secrets for private human collection. for passkey, use a json-encoded fido cxf passkey object, or leave an optional passkey field unset for browser registration.",
      ),
  })
  .strict()
  .refine(validFieldSensitivity);
const createSpec = z
  .object({
    description: text()
      .optional()
      .describe(
        "recognizable site or service name only; display text, not destination policy.",
      ),
    domain: credentialDomain
      .describe(
        "login hostname without a scheme or path. shows the site's icon and hostname on collection pages and previews; anyone with the link can read it without the token. display only, not destination policy.",
      )
      .optional(),
    fields: z
      .array(definition)
      .min(1)
      .max(32)
      .describe(
        "ordered field definitions. list them in the website's top-to-bottom order; the user-facing collection form renders this order unchanged.",
      )
      .refine(
        (fields) =>
          new Set(fields.map((field) => field.name)).size === fields.length,
        "field names must be unique.",
      ),
  })
  .strict();
const onePasswordLogin = z
  .object({
    website: z
      .string()
      .url()
      .max(2083)
      .regex(/^https:\/\//)
      .describe("https login page for this login."),
    reason: z.string().max(100).optional(),
    keywords: z.array(z.string().min(1).max(50)).min(1).max(5).optional(),
  })
  .strict();
const onePasswordCreateSpec = z
  .object({
    account: z
      .string()
      .min(1)
      .describe(
        "key (not id) of a connected 1password credential_account item in the same vault. accounts are not shared across vaults; each end user's vault connects its own.",
      ),
    logins: z
      .array(onePasswordLogin)
      .min(1)
      .max(5)
      .describe(
        "1-5 logins the account owner approves together in one request, each with the site it signs in to.",
      ),
    goal: z
      .string()
      .max(140)
      .optional()
      .describe("short request goal shown to the account owner."),
  })
  .strict();

const managedAuthCreateSpec = z
  .object({
    connection_id: z
      .string()
      .min(1)
      .describe(
        "hosted login agent connection id from manage_auth_connections action list or get. it must be in the vault's project and have a saved KERNEL credential; a connection that needs reauthentication qualifies, while one without a saved credential or with an external credential provider does not.",
      ),
    description: text()
      .optional()
      .describe(
        "optional site or service display name. set only at creation and immutable afterward.",
      ),
  })
  .strict();

function onePasswordCredentialSpec(
  spec: z.infer<typeof onePasswordCreateSpec>,
) {
  return {
    provider: "1password" as const,
    account: spec.account,
    requests: {
      version: 2,
      ...(spec.goal !== undefined && { goal: spec.goal }),
      entries: spec.logins.map((login) => ({
        type: "login",
        parameters: { website: login.website },
        ...(login.reason !== undefined && { reason: login.reason }),
        ...(login.keywords !== undefined && { keywords: login.keywords }),
      })),
    },
  };
}

function publicCredentialFieldNames(item: VaultItem): Set<string> {
  if (item.type !== "credential" || !("fields" in item.spec)) return new Set();
  const names = new Set<string>();
  const publicNames = new Set<string>();
  for (const field of item.spec.fields) {
    if (names.has(field.name)) return new Set();
    names.add(field.name);
    if (isPublicCredentialField(field)) publicNames.add(field.name);
  }
  return publicNames;
}

const updateSpec = z
  .object({
    description: text()
      .optional()
      .describe(
        "replacement site/service display name. empty string clears it.",
      ),
    domain: z
      .union([credentialDomain, z.literal("")])
      .describe(
        "replacement display-only hostname, visible to anyone with the collection link. empty string clears it.",
      )
      .optional(),
    remove_fields: z
      .array(fieldName())
      .min(1)
      .max(32)
      .refine((names) => new Set(names).size === names.length)
      .describe(
        "field names to delete together with their stored values. at least one field must remain.",
      )
      .optional(),
    add_fields: z
      .array(definitionInput)
      .min(1)
      .max(32)
      .refine(
        (fields) =>
          new Set(fields.map((field) => field.name)).size === fields.length,
        "field names must be unique.",
      )
      .describe(
        "field definitions to append after removals. the resulting names must be unique, with at most 32 fields. set any initial values in fields in the same update. a required passkey needs a value there; a required totp can be left unset for collection.",
      )
      .optional(),
    fields: z
      .record(
        fieldName(),
        z.strictObject({
          value: text()
            .nullable()
            .describe(
              "replacement value matching the field type (up to 16 kib in utf-8). null or empty string clears the stored value immediately; clearing a required passkey is not allowed.",
            ),
        }),
      )
      .refine(
        (fields) =>
          Object.keys(fields).length >= 1 && Object.keys(fields).length <= 32,
      )
      .optional(),
  })
  .strict()
  .refine(
    (spec) =>
      spec.description !== undefined ||
      spec.domain !== undefined ||
      spec.remove_fields !== undefined ||
      spec.add_fields !== undefined ||
      spec.fields !== undefined,
  )
  .refine((spec) =>
    (spec.add_fields ?? []).every((field) => {
      if (field.required === false || field.type !== "passkey") return true;
      const value = spec.fields?.[field.name]?.value;
      return typeof value === "string" && value.length > 0;
    }),
  );

export function registerVaultCredentialTools(
  server: McpServer,
  dependencies: McpDependencies,
) {
  server.registerTool(
    "manage_vault_credentials",
    {
      description:
        'configure credentials in a per-user vault. first use manage_vault_items action "list" and reuse an existing credential for the site; never claim access the vault does not hold. provider:"managed_auth" reuses an existing same-project connection with a saved KERNEL credential; it stores no values, follows future saved-credential changes, and has no collection form. for a new login, ask the user to choose: is it saved in their own 1password, or would they rather enter it in a secure KERNEL form? never choose the provider for them. 1password supports personal, non-shared logins only, not passkeys. offer KERNEL-hosted collection if 1password is unsuitable or declined. ' +
        'KERNEL: "create" defines a form; "update" edits it with the current version. omit values for private collection, and give the returned bearer url only to the intended user outside the agent-controlled browser. never ask for passwords, totp seeds, or passkeys in chat or store card data here. to reopen collection, use manage_vault_items action "invoke" with operation "collect". when ready, use manage_vault_items action "invoke" with operation "fill" for a regular form or "webmcp_invoke" for a site tool when advertised. obtain explicit user approval before using a credential. ' +
        '1password: reuse a connected credential_account from this vault, or call "connect_account" with provider="1password" and a new key. share the authorization link privately with the owner; use manage_vault_items action "get" to see when it is connected. confirm which 1-5 logins to request, then use "create" and manage_vault_items action "invoke" with operation "1pw_create_access_request". no approval link exists before that request. give the returned onepassword:// link unchanged to the owner outside the agent-controlled browser; never open, decode, or approve it yourself. only after approval, use manage_browsers action "create" with the vault attached and manage_vault_items action "invoke" with operation "1pw_fill". the extension fills and submits; KERNEL stores no login values. imported approvals and stored tokens are api-only; never ask for their keys, tokens or references in chat. ' +
        "writes are not retried automatically; reconcile conflicts or uncertain outcomes first.",
      inputSchema: vaultToolInput({
        ...vaultItemSchema,
        key: vaultKeySchema(),
        action: z.enum(["create", "update", "connect_account"]),
        provider: z
          .enum(["kernel", "1password", "managed_auth"])
          .describe(
            '(create, connect_account) credential source. managed_auth reuses an existing connection with a saved KERNEL credential. for a newly collected credential, ask the user to choose between "kernel" and "1password". connect_account supports only "1password". update accepts only KERNEL credentials.',
          )
          .optional(),
        spec: z
          .union([
            createSpec,
            onePasswordCreateSpec,
            managedAuthCreateSpec,
            updateSpec,
          ])
          .describe(
            "(create, update) KERNEL create: description, domain, and ordered fields. 1password create: account key, logins, and optional goal. managed_auth create: connection_id and optional immutable description. KERNEL update: domain, description, remove_fields, add_fields, and/or values by field name; omitted properties are preserved.",
          )
          .refine(
            (spec) =>
              Buffer.byteLength(JSON.stringify(spec), "utf8") <= 128 * 1024,
          )
          .optional(),
        version: z
          .number()
          .int()
          .safe()
          .positive()
          .describe("required for update; current item version.")
          .optional(),
        expected_item_id: z
          .string()
          .min(1)
          .describe(
            "update-only immutable identity precondition from an earlier read.",
          )
          .optional(),
      }),
      annotations: {
        title: "configure KERNEL vault credentials",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, ctx) => {
      if (!ctx.http?.authInfo) throw new Error("authentication required");
      const project = projectForOperation(ctx.http.authInfo, params);
      const client = dependencies.createKernelClient(
        ctx.http.authInfo.token,
        project,
      );
      const options = { maxRetries: 0, signal: ctx.mcpReq.signal };
      try {
        if (
          params.action !== "update" &&
          (params.version !== undefined ||
            params.expected_item_id !== undefined)
        )
          return errorResponse("version and expected_item_id are update-only.");
        if (
          params.action === "update" &&
          params.provider !== undefined &&
          params.provider !== "kernel"
        )
          return errorResponse(
            `${params.provider} credentials cannot be updated.`,
          );
        if (params.action !== "update" && params.provider === undefined)
          return errorResponse(
            'provider is required. use provider: "managed_auth" only to reuse an existing connection with a saved KERNEL credential; otherwise ask the user whether they prefer KERNEL-hosted collection (provider: "kernel") or 1password brokered approval (provider: "1password") before creating credentials.',
          );
        const target = { project, vault: params.vault, key: params.key };
        if (params.action === "connect_account") {
          if (params.provider !== "1password")
            return errorResponse(
              'connect_account supports only provider: "1password".',
            );
          if (params.spec !== undefined)
            return errorResponse("spec is not accepted for connect_account.");
          const account = await client.vaults.items.upsert(
            params.key,
            {
              id_or_name: params.vault,
              type: "credential_account",
              spec: {
                provider: "1password",
                authorization: {
                  method: "oauth",
                  client: { type: "kernel_managed" },
                },
              },
            },
            options,
          );
          return vaultItemResponse(account, target);
        }
        if (params.spec === undefined)
          return errorResponse("spec is required for create and update.");
        if (params.action === "create" && params.provider === "1password") {
          const spec = onePasswordCreateSpec.safeParse(params.spec);
          if (!spec.success)
            return errorResponse(
              'provider: "1password" create requires spec {account, logins, goal?}. no request was sent.',
            );
          const credential = await client.vaults.items.upsert(
            params.key,
            {
              id_or_name: params.vault,
              type: "credential",
              spec: onePasswordCredentialSpec(spec.data),
            },
            options,
          );
          return vaultItemResponse(credential, target);
        }
        if (params.action === "create" && params.provider === "managed_auth") {
          const spec = managedAuthCreateSpec.safeParse(params.spec);
          if (!spec.success)
            return errorResponse(
              'provider: "managed_auth" create requires spec {connection_id, description?}. no request was sent.',
            );
          const credential = await client.vaults.items.upsert(
            params.key,
            {
              id_or_name: params.vault,
              type: "credential",
              spec: { provider: "managed_auth", ...spec.data },
            },
            options,
          );
          return vaultItemResponse(credential, target);
        }
        let item: VaultItem;
        let writtenValues: (string | undefined)[];
        if (params.action === "create") {
          const parsed = createSpec.safeParse(params.spec);
          if (!parsed.success)
            return errorResponse(
              'provider: "kernel" create requires spec {description?, domain?, fields}. no request was sent.',
            );
          const spec = parsed.data;
          item = await client.vaults.items.upsert(
            params.key,
            {
              id_or_name: params.vault,
              type: "credential",
              spec: { provider: "kernel", ...spec },
            },
            options,
          );
          const publicNames = publicCredentialFieldNames(item);
          writtenValues = spec.fields
            .filter((field) => !publicNames.has(field.name))
            .map((field) => field.value);
        } else {
          if (params.version === undefined)
            return errorResponse("version is required for update.");
          const parsed = updateSpec.safeParse(params.spec);
          if (!parsed.success)
            return errorResponse(
              "update requires spec {description?, domain?, remove_fields?, add_fields?, fields?}. no request was sent.",
            );
          const spec = parsed.data;
          item = await client.vaults.items.update(
            params.key,
            {
              id_or_name: params.vault,
              type: "credential",
              version: params.version,
              ...(params.expected_item_id !== undefined && {
                expected_item_id: params.expected_item_id,
              }),
              spec,
            },
            options,
          );
          const publicNames = publicCredentialFieldNames(item);
          writtenValues = Object.entries(spec.fields ?? {})
            .filter(([name]) => !publicNames.has(name))
            .map(([, field]) => field.value ?? undefined);
        }
        return vaultItemResponse(item, target, writtenValues);
      } catch (error) {
        throwVaultError("manage_vault_credentials", params.action, error);
      }
    },
  );
}
