import { APIError } from "@onkernel/sdk";
import { z } from "zod";
import {
  apiErrorCode,
  errorResponse,
  jsonResponse,
  throwToolError,
} from "@/lib/mcp/responses";
import { isPasskeyOperation } from "@/lib/mcp/vault-schemas";

type OutputFields = { [key: string]: OutputFields | null };

function fields(names: string): OutputFields {
  return Object.fromEntries(names.split(" ").map((name) => [name, null]));
}

export const vaultFields = fields("id name created_at updated_at");
export const vaultProviderConfigFields = fields(
  "id name provider client_id publishable_key test_mode environment vault_id created_at updated_at",
);
const operationFields = fields("type description");
const totalFields = fields("type display_text amount");
// Access-request IDs, provider paths, and identities are omitted. Returned
// entry IDs are kept so 1pw_fill can select among approved logins.
const onePasswordRequestEntryFields = {
  ...fields("type reason keywords"),
  parameters: fields("website"),
};
const onePasswordRequestFields = {
  ...fields("version goal"),
  entries: onePasswordRequestEntryFields,
};
const onePasswordReturnedEntryFields = {
  ...onePasswordRequestEntryFields,
  ...fields("id"),
};
const paymentMethodFields = {
  ...fields(
    "id provider type is_default status status_reason expires_at issuer_reference valid_until",
  ),
  display: fields("label brand last4"),
  capabilities: { single_use_card: fields("eligible reasons") },
  action: fields("name url"),
  balance: { available: fields("amount currency") },
};
const linkUserInfoFields = {
  ...fields(
    "id email first_name last_name name phone eligible_for_balance default_spend_request_currency",
  ),
  address: fields("line1 line2 city state postal_code country"),
  agent_wallet_spend_limits: {
    per_transaction: fields("limit"),
    daily: fields("limit used remaining"),
    thirty_day: fields("limit used remaining"),
  },
  agent_wallet_step_up: fields("status action_url"),
};
const linkShippingAddressFields = {
  ...fields("id is_default nickname"),
  address: fields(
    "name line_1 line_2 locality dependent_locality administrative_area postal_code sorting_code country_code",
  ),
};

// Allow public metadata, including future operation names, but never unknown
// provider fields, free-form metadata, or opaque event data.
export const vaultItemFields: OutputFields = {
  ...fields("id key type version description created_at updated_at expires_at"),
  available_operations: operationFields,
  available_expansions: operationFields,
  action: fields("name url connect_url expires_at"),
  expanded: {
    payment_methods: paymentMethodFields,
    link_user_info: linkUserInfoFields,
    link_shipping_addresses: linkShippingAddressFields,
  },
  spec: {
    ...fields(
      "provider wallet user_id payment_method_id card_id amount currency merchant merchant_name merchant_url merchant_country merchant_category merchant_category_code context expires_at description account connection_id access_token_expires_at card_mode subtotal shipping tax discount domain",
    ),
    requests: onePasswordRequestFields,
    fields: fields("name label type required sensitive"),
    provider_config: fields("id name"),
    authorization: {
      ...fields("method token_refresh"),
      client: { type: null, provider_config: fields("id name") },
    },
    single_use_card: fields("reference"),
    totals: totalFields,
    recurring: fields("interval interval_count"),
    line_items: {
      ...fields(
        "name title quantity unit_amount amount brand options description sku url image_url product_url",
      ),
      totals: totalFields,
    },
  },
  state: {
    ...fields(
      "provider status status_reason user_id domains payment_method_id funding_status source credential_type",
    ),
    fields: { "*": fields("has_value type") },
    access_request: {
      ...fields("state has_autofill_token granted_count goal"),
      request: {
        ...fields("version goal"),
        entries: onePasswordReturnedEntryFields,
      },
      entries: onePasswordReturnedEntryFields,
    },
    preparation: fields(
      "id status browser_id merchant_origin environment created_at expires_at approval_url",
    ),
    masks: fields("brand last4 token_last4"),
    aliases: fields("number cvc exp_month exp_year"),
    authorization: fields(
      "id status psp merchant amount amount_cents currency created_at expires_at approval_url browser_id reason psp_error_code expected_cents actual_cents amount_authority amount_verified charged_amount_cents charged_currency charged_kind replay_attempted replay_status replay_delivered",
    ),
  },
};

export const vaultOperationResultFields: OutputFields = {
  ...fields("type status error_code rp_id payment_method_id"),
  fields: fields("index status error_code"),
  payment_method: paymentMethodFields,
};

export const vaultEventFields: OutputFields = {
  ...fields("id name created_at browser_id"),
  data: fields(
    "reason status authorization_id preparation_id vault_session_id request_kind outcome_reason provider_status provider_code provider_request_id provider_payment_status provider_error_type provider_error_code provider_decline_code provider_error_param provider_http_status provider_response_bytes provider_latency_ms payment_intent_id payment_method_id checkout_session_id replay_attempted replay_delivered charged_amount_cents charged_currency charged_kind expected_cents actual_cents currency actual_currency intent_status amount_verified psp_error_code",
  ),
};

// Native 1Password approvals are human actions: the account owner opens the link
// in their 1Password app, and it grants nothing until they approve there. Only a
// link in the exact native form is forwarded, without the API's free-text
// instructions; anything else, including legacy nonce approval pages, is reduced
// to the action name.
const onePasswordAccessApproval = "1password_access_approval";

function isNativeOnePasswordApprovalLink(value: string): boolean {
  try {
    const url = new URL(value);
    const references = url.searchParams.getAll("access_request_reference");
    return (
      url.protocol === "onepassword:" &&
      url.host === "grant-brokered-access" &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.pathname === "" &&
      !url.hash &&
      [...url.searchParams.keys()].length === 1 &&
      references.length === 1 &&
      /^[A-Za-z0-9_-]{1,65536}$/.test(references[0])
    );
  } catch {
    return false;
  }
}

const urlFields = new Set([
  "url",
  "connect_url",
  "approval_url",
  "merchant_url",
  "merchant_origin",
  "image_url",
  "product_url",
  "action_url",
]);
const secretURLKeys = new Set([
  "code",
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "password",
]);

export function isDisplaySafeVaultURL(value: string): boolean {
  try {
    const url = new URL(value);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return false;
    for (const params of [
      url.searchParams,
      new URLSearchParams(url.hash.slice(1)),
    ]) {
      for (const key of params.keys()) {
        if (secretURLKeys.has(key.toLowerCase())) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function isPublicCredentialField(
  field: { type?: string; sensitive?: boolean } | undefined,
): boolean {
  return (
    field?.sensitive === false &&
    (field.type === "text" || field.type === "email")
  );
}

const credentialValuesSchema = z
  .object({
    type: z.literal("credential"),
    spec: z.object({
      fields: z.array(
        z.object({
          name: z.string(),
          type: z.string(),
          sensitive: z.boolean().optional(),
        }),
      ),
    }),
    state: z.object({
      fields: z.record(
        z.string(),
        z.object({ has_value: z.boolean(), value: z.string().optional() }),
      ),
    }),
  })
  .refine(
    ({ spec }) =>
      new Set(spec.fields.map((field) => field.name)).size ===
      spec.fields.length,
  );

export function projectVaultOutput(
  value: unknown,
  allowed: OutputFields | null,
): unknown {
  if (value === null) return null;
  if (Array.isArray(value)) {
    return value.map((item) => projectVaultOutput(item, allowed));
  }
  if (allowed === null) {
    return typeof value === "object" ? null : value;
  }
  if (typeof value !== "object") {
    throw new Error("invalid vault response shape");
  }
  if (Object.prototype.hasOwnProperty.call(allowed, "*")) {
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [
        key,
        projectVaultOutput(field, allowed["*"]),
      ]),
    );
  }
  const result: Record<string, unknown> = {};
  for (const [key, children] of Object.entries(allowed)) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const field = Reflect.get(value, key);
    if (
      urlFields.has(key) &&
      !(key === "action_url" && field === null) &&
      (typeof field !== "string" || !isDisplaySafeVaultURL(field))
    ) {
      continue;
    }
    result[key] = projectVaultOutput(field, children);
  }
  if (
    allowed === vaultItemFields &&
    z
      .object({ name: z.literal(onePasswordAccessApproval) })
      .safeParse(result.action).success
  ) {
    const url = z
      .object({ url: z.string().refine(isNativeOnePasswordApprovalLink) })
      .safeParse(Reflect.get(value, "action"));
    result.action = url.success
      ? { name: onePasswordAccessApproval, url: url.data.url }
      : { name: onePasswordAccessApproval };
  }
  if (allowed === vaultItemFields) {
    const recovery = z
      .object({
        type: z.enum(["card", "payment_request"]),
        spec: z.object({ provider: z.literal("kernel") }),
        state: z.object({ status: z.literal("recovery_required") }),
        available_operations: z.array(
          z.object({ type: z.string(), description: z.string().optional() }),
        ),
      })
      .safeParse(result);
    if (recovery.success) {
      result.available_operations = recovery.data.available_operations.filter(
        ({ type }) => type === "restart_verification",
      );
      delete result.action;
      const state = z.record(z.string(), z.unknown()).parse(result.state);
      for (const field of ["authorization", "preparation"]) {
        const detail = state[field];
        if (detail && typeof detail === "object")
          Reflect.deleteProperty(detail, "approval_url");
      }
    }
  }
  if (
    allowed === vaultOperationResultFields &&
    result.type === "1pw_fill" &&
    (typeof result.error_code !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(result.error_code))
  ) {
    delete result.error_code;
  }
  if (allowed === vaultItemFields && result.type === "credential") {
    const credential = credentialValuesSchema.safeParse(value);
    if (credential.success) {
      const { spec, state } = credential.data;
      result.state = {
        ...z.record(z.string(), z.unknown()).parse(result.state),
        fields: Object.fromEntries(
          Object.entries(state.fields).map(([name, field]) => [
            name,
            {
              has_value: field.has_value,
              ...(isPublicCredentialField(
                spec.fields.find((definition) => definition.name === name),
              ) &&
                field.has_value &&
                field.value !== undefined && { value: field.value }),
            },
          ]),
        ),
      };
    }
  }
  return result;
}

function secretVariants(secrets: (string | undefined)[]) {
  return secrets
    .filter((secret): secret is string => !!secret)
    .flatMap((secret) => [secret, encodeURIComponent(secret)]);
}

function containsVaultSecret(value: unknown, secrets: string[]): boolean {
  if (typeof value === "string")
    return secrets.some((secret) => value.includes(secret));
  if (value && typeof value === "object") {
    return Object.values(value).some((field) =>
      containsVaultSecret(field, secrets),
    );
  }
  return false;
}

function redactVaultSecrets(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") {
    let text = value;
    for (const secret of secrets) text = text.split(secret).join("[redacted]");
    return text;
  }
  if (Array.isArray(value))
    return value.map((field) => redactVaultSecrets(field, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [
        key,
        redactVaultSecrets(field, secrets),
      ]),
    );
  }
  return value;
}

export function vaultResponse(
  value: unknown,
  secrets: (string | undefined)[] = [],
) {
  return jsonResponse(redactVaultSecrets(value, secretVariants(secrets)));
}

type VaultItemTarget = {
  project?: string;
  vault: string;
  key: string;
};

const advertisedOperationsSchema = z.object({
  available_operations: z.array(
    z.object({
      type: z
        .string()
        .min(1)
        .refine((value) => value.trim().length > 0),
    }),
  ),
});

export function vaultObservationHints(
  target: VaultItemTarget,
  after?: string,
  includeDeleted = false,
) {
  const eventHint = {
    tool: "manage_vault_items",
    arguments: {
      ...target,
      action: "events",
      wait: 0,
      ...(after !== undefined && { after }),
      ...(includeDeleted && { include_deleted: true }),
    },
  };
  if (includeDeleted) return [eventHint];
  return [
    {
      tool: "manage_vault_items",
      arguments: { ...target, action: "get", wait: 0 },
    },
    eventHint,
  ];
}

export function vaultItemResponse(
  item: unknown,
  target: VaultItemTarget,
  secrets: (string | undefined)[] = [],
) {
  const projected = projectVaultOutput(item, vaultItemFields);
  const typed = z
    .object({
      type: z.string(),
      spec: z
        .object({
          provider: z.string().optional(),
          account: z.string().optional(),
        })
        .optional(),
    })
    .safeParse(projected);
  const onePasswordAccount =
    typed.success && typed.data.type === "credential_account";
  const onePasswordCredential =
    typed.success &&
    typed.data.type === "credential" &&
    typed.data.spec?.provider === "1password";
  const managedAuthCredential =
    typed.success &&
    typed.data.type === "credential" &&
    typed.data.spec?.provider === "managed_auth";
  const credential =
    typed.success &&
    typed.data.type === "credential" &&
    !onePasswordCredential &&
    !managedAuthCredential;
  const credentialProviderGuidance = onePasswordAccount
    ? onePasswordAccountGuidance
    : onePasswordCredential
      ? typed.data.spec?.account === undefined
        ? [...onePasswordCredentialGuidance, onePasswordStoredTokenGuidance]
        : onePasswordCredentialGuidance
      : managedAuthCredential
        ? managedAuthCredentialGuidance
        : undefined;
  const advertised = advertisedOperationsSchema.safeParse(projected);
  const payment = z
    .object({
      type: z.enum(["card", "wallet", "payment_request"]),
      spec: z.object({
        provider: z.enum(["link", "agentcard", "kernel", "shop_pay", "vgs"]),
      }),
    })
    .safeParse(projected);
  const cardProvider =
    payment.success && payment.data.type === "card"
      ? payment.data.spec.provider
      : undefined;
  const paymentRequestProvider =
    payment.success && payment.data.type === "payment_request"
      ? payment.data.spec.provider
      : undefined;
  const purchaseProvider = cardProvider ?? paymentRequestProvider;
  const kernelCardSource = z
    .object({
      type: z.literal("card"),
      spec: z.object({ provider: z.literal("kernel") }),
      state: z.object({
        source: z.enum(["payment_method", "single_use_card"]).optional(),
      }),
    })
    .safeParse(projected);
  const singleUseKernelCard =
    kernelCardSource.success &&
    kernelCardSource.data.state.source === "single_use_card";
  const linkWallet = z
    .object({
      type: z.literal("wallet"),
      spec: z.object({ provider: z.literal("link") }),
    })
    .safeParse(projected);
  const importedLinkWallet = z
    .object({
      type: z.literal("wallet"),
      spec: z.object({
        provider: z.literal("link"),
        authorization: z.object({
          client: z.object({ type: z.literal("customer_managed") }),
          token_refresh: z.enum(["kernel", "customer"]).optional(),
        }),
      }),
    })
    .safeParse(projected);
  const isRequestedPurchase = z
    .object({ state: z.object({ status: z.literal("requested") }) })
    .safeParse(projected).success;
  // A requested Link or Shop Pay purchase's authorize hint is incomplete without checkout context.
  const checkoutAuthorize =
    (purchaseProvider === "link" || purchaseProvider === "shop_pay") &&
    isRequestedPurchase;
  // A requested Kernel purchase or any VGS card advertising authorize requires browser_id.
  const browserAuthorize =
    purchaseProvider === "vgs" ||
    (purchaseProvider === "kernel" && isRequestedPurchase);
  const webmcpInvokeAdvertised =
    advertised.success &&
    advertised.data.available_operations.some(
      ({ type }) => type === "webmcp_invoke",
    );
  const passkeyOperationAdvertised =
    advertised.success &&
    advertised.data.available_operations.some(({ type }) =>
      isPasskeyOperation(type),
    );
  const secretValues = secretVariants(secrets);
  const safeHint = (hint: unknown) => !containsVaultSecret(hint, secretValues);
  return vaultResponse(
    {
      item: projected,
      hints: {
        observation: vaultObservationHints(target).filter(safeHint),
        invocation: advertised.success
          ? advertised.data.available_operations
              .filter(
                ({ type }) =>
                  type !== "1pw_update_access_token" &&
                  type !== "update_access_token",
              )
              .map(({ type }) => ({
                tool: "manage_vault_items",
                arguments: { ...target, action: "invoke", operation: type },
                requires_user_approval: type !== "1pw_access_request_status",
                ...(checkoutAuthorize &&
                  type === "authorize" && {
                    required_inputs: ["browser_id", "page_url"],
                  }),
                ...(browserAuthorize &&
                  type === "authorize" && {
                    required_inputs: ["browser_id"],
                  }),
                ...(isPasskeyOperation(type) && {
                  required_inputs: ["browser_id"],
                }),
                ...(type === "1pw_fill" && {
                  required_inputs: ["browser_id", "page_url"],
                }),
                ...(type === "remove_payment_method" && {
                  required_inputs: ["payment_method_id"],
                }),
                ...(type === "confirm_transaction" && {
                  required_inputs: [
                    "status",
                    "transaction_type",
                    "amount",
                    "currency",
                    "occurred_at",
                  ],
                }),
              }))
              .filter(safeHint)
          : [],
      },
      guidance: [
        ...(credentialProviderGuidance ??
          (credential
            ? [
                "present the collection url only to the intended user in a private surface, outside the agent-controlled browser. it is a bearer credential. never ask for passwords, totp seeds, codes, or passkeys in chat. passkeys have no hosted input. " +
                  "the form accepts a totp setup key (16-103 base32 characters; spaces and dashes allowed) or its otpauth://totp link. leaving it blank keeps an existing seed. the form shows the code and asks the user to confirm it against their authenticator app. KERNEL-hosted collection checks the current or adjacent 30-second window and saves nothing if it does not match. no hotp or custom algorithms, digits, or periods. browser fill writes a six-digit hmac-sha1 code for the current 30-second window, preserving leading zeros and never filling the seed.",
                "mcp returns field definitions, has_value, version, collection expiry, and explicitly non-sensitive text/email values. sensitive values, totp seeds, and passkeys are never returned. ready means required values exist, not that login succeeded. listing does not renew collection links.",
                'use manage_vault_items action "invoke" with operation "collect" when advertised to reopen the full form without clearing values or changing readiness or version. wait observes readiness, not edits to ready items. compare versions using manage_vault_items action "get" without wait; a change can also come from an api update, so it does not identify a specific form submission.',
                'use manage_vault_credentials action "create" or "update". on create, inspect the website and list the named field definitions in its natural top-to-bottom order; that array order directly controls the user-facing collection form. use optional non-secret labels for human-readable text; stable names remain authoritative for state, updates, and fill. use a per-user vault, a recognizable site-name-only description, and sensitive:false for usernames/emails. password, totp, and passkey fields must be sensitive. updates require the current version; supply expected_item_id when bound to an earlier read. remove_fields deletes definitions and values, add_fields appends definitions, then fields sets values; change a definition by removing and adding it again. omitted properties remain. adding a required totp field without a value or clearing one reopens collection, like a password; the item is pending_collection until the form or a later update sets it. clearing an optional field does not prevent readiness. for browser passkey registration, add an optional empty passkey field. do not store payment-card data in credential items; use wallet, payment_request, or card items for payment checkout.',
                'invocation hints are not approval to execute. use manage_vault_items action "invoke" with operation "fill" when advertised, supplying browser_id and ordered field/selector bindings, never values. passkeys cannot be selector-filled; use the same action with operation "arm_passkey" for WebAuthn sign-in or "register_passkey" to create a passkey when advertised. bind the vault with manage_browsers action "create", authorize the destination, and follow the advertised description. fill does not submit or navigate; real values enter the browser and may be read by an agent with browser access. fill is safe to retry after a failed or unknown outcome; do not fall back to aliases.',
              ]
            : [
                "ask the user to complete returned provider actions. never request card data or oauth codes/tokens in chat; imported grants must come from a trusted backend. read operation descriptions and obtain explicit user approval before invoking.",
                "invocation hints are not approval to execute. availability may change; invoke rechecks the advertised operations. ready does not mean paid.",
                ...(payment.success && payment.data.type === "wallet"
                  ? [
                      "wallets connect a payment provider; they are not fillable cards. when item.description is present, follow it for this provider's checkout flow. use manage_vault_payment_requests where enabled for one link or KERNEL purchase, or manage_vault_cards for link, KERNEL, shop pay, and agentcard card items, then inspect the purchase item's state and advertised operations.",
                    ]
                  : []),
                ...(payment.success &&
                payment.data.spec.provider === "kernel" &&
                !singleUseKernelCard
                  ? [kernelWalletGuidance]
                  : []),
                ...(linkWallet.success ? [linkWalletBalanceGuidance] : []),
                ...(importedLinkWallet.success
                  ? [
                      importedLinkWallet.data.spec.authorization
                        .token_refresh === "customer"
                        ? customerRefreshedLinkWalletGuidance
                        : kernelRefreshedLinkWalletGuidance,
                    ]
                  : []),
                ...(payment.success &&
                payment.data.type === "wallet" &&
                payment.data.spec.provider === "shop_pay"
                  ? [shopPayWalletGuidance]
                  : []),
                ...(cardProvider === "kernel"
                  ? singleUseKernelCard
                    ? [kernelSingleUseCardGuidance]
                    : [
                        kernelPaymentMethodCardGuidance,
                        kernelTransactionGuidance,
                        kernelTerminalGuidance,
                      ]
                  : []),
                ...(cardProvider === "link" ? linkCardGuidance : []),
                ...(cardProvider === "shop_pay" ? shopPayCardGuidance : []),
                ...(cardProvider === "vgs" ? vgsCardGuidance : []),
                ...(paymentRequestProvider === "link"
                  ? linkPaymentRequestGuidance
                  : []),
                ...(paymentRequestProvider === "kernel"
                  ? [
                      kernelPaymentRequestGuidance,
                      kernelPaymentRequestTransactionGuidance,
                      kernelPaymentRequestTerminalGuidance,
                    ]
                  : []),
                ...(cardProvider === "agentcard"
                  ? [
                      "agentcard aliases remain supported for explicitly chosen egress-substitution integrations: use only returned state.aliases in a browser created with this vault attached, respecting returned permitted domains. checkout hold, approval, and replay remain supported; observe checkout authorization and approval urls. never fall back to aliases after an uncertain fill or preparation.",
                      "for checkout preparation, supply the api-required checkout context and deliver the returned approval url and keep the approval page open. poll the item until ready_to_submit, then submit native pay before state.preparation.expires_at. readiness lasts at most 30 seconds; polling does not extend it. preparations are single-use even after failure or expiry. preparation consumed means claimed, not payment success.",
                      "interpret state.authorization evidence conservatively. amount_authority processor comes from a processor request or payment, agent from the item declaration, page from the checkout total, none means no amount was named, and display_only is a recovered authorization without a provider read; agent and display_only do not prove what was charged. amount_verified is absent when there was no charge to compare. charged_kind none means tokenization for a later merchant charge; an absent charged_kind, charged amount, or currency means the provider observed none, so use item events and the merchant order record.",
                    ]
                  : []),
                ...(purchaseProvider === "link" ||
                purchaseProvider === "shop_pay"
                  ? []
                  : [
                      "observe get/events for outcomes. do not retry failed, timed-out, rejected, or indeterminate payments or reconfigure a card to retry them.",
                    ]),
                ...(singleUseKernelCard
                  ? []
                  : purchaseProvider === "kernel" &&
                      advertised.success &&
                      advertised.data.available_operations.some(
                        ({ type }) => type === "restart_verification",
                      )
                    ? [kernelVerificationGuidance]
                    : [
                        ...(purchaseProvider === "kernel"
                          ? [
                              "recovery_required is an unresolved original outcome, not decline or expiry. stop payment attempts; " +
                                kernelSupportGuidance,
                            ]
                          : purchaseProvider === "shop_pay"
                            ? [shopPayRecoveryGuidance]
                            : [
                                "recovery_required is an unresolved original outcome, not decline or expiry. stop payment attempts. for a link purchase, reads may reconcile a known request; otherwise, with user confirmation, delete the unusable item and create a new one, and tell the user to approve only the new request. deleting or recreating never proves the original payment did not occur. other providers may still block deletion and require support.",
                              ]),
                      ]),
              ])),
        ...(credential && passkeyOperationAdvertised
          ? [passkeyCredentialGuidance]
          : []),
        ...(webmcpInvokeAdvertised ? [webmcpInvokeItemGuidance] : []),
      ],
    },
    secrets,
  );
}

const paymentMethodOperationResultSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("add_payment_method"),
    payment_method: z
      .object({
        id: z.string().min(1),
        provider: z.literal("kernel"),
        type: z.string().min(1),
        is_default: z.boolean(),
        display: z.object({}).passthrough(),
        capabilities: z.object({}).passthrough(),
        status: z.literal("pending_enrollment"),
        action: z.object({
          name: z.enum(["card_enrollment", "card_ingest"]),
          url: z.string().min(1),
        }),
        expires_at: z.string().min(1),
      })
      .passthrough(),
  }),
  z.object({
    type: z.literal("remove_payment_method"),
    payment_method_id: z.string().min(1),
    status: z.literal("removed"),
  }),
]);

const unrecognizedPaymentMethodOperation = () =>
  errorResponse(
    "operation returned an unrecognized payment-method response. inspect the wallet and its payment_methods expansion before acting; do not retry automatically.",
  );

export function paymentMethodOperationResponse(result: unknown) {
  let projected: unknown;
  try {
    projected = projectVaultOutput(result, vaultOperationResultFields);
  } catch {
    return unrecognizedPaymentMethodOperation();
  }
  const parsed = paymentMethodOperationResultSchema.safeParse(projected);
  if (!parsed.success) return unrecognizedPaymentMethodOperation();
  return jsonResponse({
    result: parsed.data,
    guidance:
      parsed.data.type === "add_payment_method"
        ? parsed.data.payment_method.action.name === "card_ingest"
          ? "send result.payment_method.action.url only to the trusted card issuer backend. it is a single-use card_ingest bearer capability that expires at result.payment_method.expires_at, normally after 5 minutes; never open it in a browser, send card data through mcp, log it, or persist it. the issuer posts the card directly to that url under the server-to-server api contract. observe completion through the wallet's payment_methods expansion; issuer_reference and valid_until appear there after ingest when supplied. a failed or expired ingest does not affect the wallet's other methods."
          : "deliver result.payment_method.action.url only to the intended cardholder in a private surface. it is a single-use card_enrollment bearer capability that expires at result.payment_method.expires_at, normally after 30 minutes; never open, log, or persist it. card details go directly to the card vault. observe completion through the wallet's payment_methods expansion; a failed or expired enrollment does not affect the wallet's other methods."
        : "removed means this payment method was removed without affecting the wallet's other methods, and the wallet remains connected even if none remain. removal blocks new authorization, fill, and confirmation for purchases bound to this method, but it is not proof that a payment did not occur.",
  });
}

const onePasswordPermissionDenied =
  "the 1password account or plan does not allow this. tell the owner; filling again will not help.";

const onePasswordFillCodeGuidance: Record<string, string> = {
  autosubmitFailed:
    "autosubmitFailed: 1password filled the form, saw no new page and no removed fields for 10 seconds, and cleared what it filled. the approval is still valid: do not request access again. check the page. if it shows a verification step or the signed-in site, continue (a login with a one-time password the site did not ask for can still sign in). if the form is still showing, 1password cannot sign in to this site: do not fill again; ask the owner or use another sign-in method.",
  noActiveGrant:
    'the owner\'s approval expired or was revoked. KERNEL returned the credential to pending_authorization and dropped the approval. on the same item, use manage_vault_items action "invoke" with operation "1pw_create_access_request" and have the owner approve. do not recreate the credential.',
  credentialNotFound:
    'the approved login was deleted or moved. KERNEL returned the credential to pending_authorization and dropped the approval. on the same item, use manage_vault_items action "invoke" with operation "1pw_create_access_request" so the owner can approve another login.',
  noExistingCredentials:
    "noExistingCredentials: the owner's 1password has no usable login for this page. tell the owner instead of retrying.",
  websiteMismatch:
    "websiteMismatch: the page is not on the login's website. navigate to the login page, then fill again.",
  fillFailed:
    "1password could not complete the fill, but the form may have been filled or submitted. check the page before filling again.",
  rateLimitExceeded:
    "rateLimitExceeded: wait at least a minute before filling again.",
  serviceUnavailable: "serviceUnavailable: fill again with backoff.",
  networkError: "networkError: fill again with backoff.",
  invalidToken:
    '1password rejected the access token. for a linked account, KERNEL already attempted a refresh and retried fill if it succeeded. if the account is now reconnect_required, ask the owner to link it again using manage_vault_credentials action "connect_account" with provider "1password" and the same account key. for a stored token, the integrating developer must replace it outside mcp before another fill; never ask for the token in chat.',
  integrationKeyInvalid:
    'the 1password connection was removed or is out of date. disconnecting stops fills using this account. only with the owner\'s approval, use manage_vault_items action "invoke" with operation "1pw_disconnect" on the credential_account if advertised, then use manage_vault_credentials action "connect_account" with provider "1password" and the same account key.',
  extensionUnavailable:
    'the 1password extension failed to start. use manage_browsers action "create" with this vault in vaults, then manage_vault_items action "invoke" with operation "1pw_fill" in the new browser.',
  internal:
    "an unexpected 1password error may have happened after the fill. inspect the page.",
  insufficientScope: onePasswordPermissionDenied,
  permissionDenied: onePasswordPermissionDenied,
  featureEntitlementMissing: onePasswordPermissionDenied,
};

// onePasswordFillGuidance explains a 1pw_fill result, including what its
// extension error code means for the agent's next step.
export function onePasswordFillGuidance(result: unknown): string {
  if (result && typeof result === "object") {
    if ("status" in result && result.status === "fill_submitted") {
      return "the 1password extension reported submitting the form, not that login succeeded: check the page before continuing.";
    }
    if ("error_code" in result && typeof result.error_code === "string") {
      const code = result.error_code;
      return Object.prototype.hasOwnProperty.call(
        onePasswordFillCodeGuidance,
        code,
      )
        ? onePasswordFillCodeGuidance[code]
        : "1password returned an unrecognized error code. the form may have been filled or submitted; inspect the page and tell the owner. do not request access again or retry unchanged.";
    }
  }
  return "the form may have been filled or submitted: inspect the page to see the result before acting.";
}

const linkBalanceSetupOperationResultSchema = z.object({
  type: z.literal("link_balance_setup"),
  url: z.string().url().refine(isDisplaySafeVaultURL),
});

export function linkBalanceSetupOperationResponse(result: unknown) {
  const parsed = linkBalanceSetupOperationResultSchema.safeParse(result);
  if (!parsed.success) {
    return errorResponse(
      'operation returned an unrecognized Link balance setup response. call manage_vault_wallets action "payment_methods" before acting; do not assume setup completed.',
    );
  }
  return jsonResponse({
    result: parsed.data,
    guidance:
      "share result.url only with the intended user in a private surface; only the user can complete the Link page. the url does not expire and is the same for first-time setup, adding money, and changing the threshold. requested amounts are suggestions the page prefills, so do not assume the user accepted them or finished. call manage_vault_wallets action \"payment_methods\" again and look for a method with type balance and balance.available. available.amount is in the currency's smallest unit and available.currency is a lowercase iso 4217 code; the value is read live from Link, never stored by KERNEL, and may be absent when Link did not report it. KERNEL cards still require the user's approval because KERNEL does not yet create spend requests under Link's threshold policy.",
  });
}

// Checkout inspection fails before Link or Shop Pay receives a payment request,
// so the agent can fix the browser tab and authorize again.
export const linkCheckoutErrorCodes = [
  "browser_not_found",
  "browser_unavailable",
  "destination_denied",
  "page_not_found",
  "ambiguous_page",
  "timeout",
  "browser_error",
] as const;

export const linkCheckoutRecovery =
  "make sure the checkout is open in exactly one tab at page_url, then authorize again. if checkout inspection keeps failing, authorize without browser_id and page_url to issue a virtual card for the merchant_url origin.";
export const shopPayCheckoutRecovery =
  "make sure the checkout is open in exactly one tab at page_url, then authorize again. if checkout inspection keeps failing, authorize without browser_id and page_url to authorize for merchant_url.";

const linkCardGuidance = [
  "link cards follow this order: reach the final checkout page in a browser created with this vault attached, create the card, then after explicit user approval invoke authorize with inputs {browser_id, page_url}: the browser session id and the exact current top-level checkout url. KERNEL inspects the checkout and chooses whether to deliver a link pay token or a virtual card; you never choose or pass it. after authorization, state.credential_type reports `link_pay_token` or `card` (absence on a ready item behaves as card). you do not inspect or invoke the checkout's webmcp tools to authorize. authorize sends the user an approval request: share the approval url from item.action, then get the item until fill is advertised. to re-check, invoke authorize without browser_id and page_url. each advertised operation's description in available_operations is the source of truth for its inputs and recovery steps.",
  "fill follows its advertised description. for a link pay token, pass {browser_id, page_url} and omit fields; KERNEL supplies the token through the checkout's webmcp tool, so do not inspect or invoke it yourself. for a virtual card, also pass ordered field/selector bindings, never values; a combined expiration field requires format mm/yy or mm/yyyy. fill works on the checkout's origin in any browser with this vault attached. fill returns no card values and never submits payment: submit the checkout yourself. failed or unknown fills are safe to retry. link does not expose aliases or support egress substitution; do not use aliases from older responses.",
  `before the card is authorized at a checkout, change it with manage_vault_cards update; after that, update returns 409: delete the card and create a new one. uncertain updates enter recovery_required: do not retry the update; with user confirmation, delete the card and create a new one. authorize errors ${linkCheckoutErrorCodes.slice(0, -1).join(", ")}, and ${linkCheckoutErrorCodes.at(-1)} happen before any payment request: ${linkCheckoutRecovery} declined or expired: delete the card and create a new one. recovery_required is unusable: reads may reconcile a known request; otherwise delete it and create a new card, and tell the user to approve only the new request. every link card is limited to 50000 minor units. recurring cards keep the same per-period limit and stay ready between merchant-scheduled charges; deleting the card revokes future link charges but does not cancel the merchant subscription. if the payment result after submitting is unclear, check the merchant's order confirmation or order history before paying again.`,
];

const linkPaymentRequestGuidance = [
  "link payment_request items follow this order: reach the final checkout page in a browser created with this vault attached, create the request with manage_vault_payment_requests, then after explicit user approval invoke authorize with inputs {browser_id, page_url}. KERNEL inspects the checkout and chooses a merchant-bound link pay token or virtual card; callers never choose or receive the delivery method. after authorization, state.credential_type reports `link_pay_token` or `card` (absence on a ready item behaves as card). share the approval url from item.action, then get the item until fill is advertised. to re-check, invoke authorize without browser_id and page_url.",
  "fill follows its advertised description. for a link pay token, pass {browser_id, page_url} and omit fields; for a virtual card, also pass ordered field/selector bindings, never values. fill never submits payment. failed or unknown fills are safe to retry, but do not retry an uncertain authorization or merchant checkout.",
  `before authorization, update the full request with manage_vault_payment_requests. after authorization, unsupported changes return an api conflict; delete and create a new request only after reconciling outcomes. authorize errors ${linkCheckoutErrorCodes.slice(0, -1).join(", ")}, and ${linkCheckoutErrorCodes.at(-1)} occur before link receives a payment request: ${linkCheckoutRecovery} amount is limited to 50000 minor units; with recurring terms it is the per-period limit, and deleting the request revokes future link charges but does not cancel the merchant subscription.`,
];

const shopPayWalletGuidance =
  "a shop pay wallet connects through KERNEL's shop app. when item.action.name is shop_pay_oauth, share item.action.url unchanged only with the shopper in a private surface so they can sign in to shop and approve the connection; never open, alter, or log it. once state.status is connected, request the payment_methods expansion to list the shopper's saved shop pay cards before creating a purchase.";

const shopPayCardGuidance = [
  "a shop pay card is one purchase. spec.amount is the shopper's approval limit in minor units, up to 1000000; spec.currency must be usd. spec.context is the 100-500 character explanation shown to the shopper, and spec.totals must contain exactly one positive total no greater than amount. payment_method_id selects a card from the wallet's payment_methods expansion; omission uses the shopper's preferred card.",
  `after explicit user approval, invoke authorize with browser_id and the exact current top-level https page_url while final checkout is open. KERNEL confirms that checkout is open, sends the page to shop as the merchant, and limits fill to that origin in any browser with this vault attached. omitting both authorizes for spec.merchant_url. checkout inspection errors happen before shop pay receives a payment request: ${shopPayCheckoutRecovery} when item.action contains an approval url, share it unchanged only with the shopper, then observe get/events until fill is advertised.`,
  'invoke advertised fill with ordered field/selector bindings and never values. card fields include number, expiration (format "MM/YY" or "MM/YYYY"), cvc, exp_month, and exp_year. shop pay can also supply its stored billing address. billing_first_name and billing_last_name are available only when shop pay returns them separately; billing_name is never split. request only needed billing fields because an absent or empty field returns field_unavailable before any browser write. fill never submits checkout or proves payment.',
  "after the merchant outcome is observed, invoke confirm_transaction exactly once. shop pay accepts transaction_type `PURCHASE`, `AUTHORIZATION`, or `CAPTURE`. required inputs are status, transaction_type, actual amount, matching currency (case-insensitive, normalized to uppercase), and occurred_at. for `APPROVED`, optional order_id and https order_url identify the order. for another outcome, optional failure_code explains why; payment_declined is used only with `DECLINED`, which takes no other code. reporting consumes the card and removes its stored card material whatever the outcome. if the outcome is unknown, reconcile manually rather than retrying checkout or guessing.",
];

const shopPayRecoveryGuidance =
  "recovery_required is an unresolved shop pay provider outcome, not decline or expiry, and the card cannot be used. when status_reason says retrieval was refused before acceptance, a later read retries. otherwise, with user confirmation, issuance recovery may be abandoned by deleting the card and creating a separately approved purchase. recovery while reporting a merchant transaction cannot be deleted and must be reconciled with support. deletion or recreation never proves the original payment did not occur.";

const earlyRoutingPaymentStep =
  'when possible, authorize before opening the payment step. use manage_vault_items action "get" with the same vault and key until fill is advertised, then open the payment step or reload/re-enter it if already open.';

const vgsCardGuidance = [
  "this vgs card was provisioned through a trusted backend with the direct api/sdk. mcp intentionally cannot create vgs configurations, wallets, or cards because card creation requires write-only pan and cvc aliases; never ask for or put those aliases in chat or tool inputs. safe reads retain provider, card_mode, purchase metadata, status, and masks only.",
  `after explicit user approval, use manage_vault_cards action "authorize" (omitting provider) or manage_vault_items action "invoke" with operation "authorize" when advertised, passing browser_id (and no page_url) for the vault-attached browser that will pay. when browser_id names a browser whose egress chains through the card vault's proxy, KERNEL tries to route it through that proxy as soon as the card is ready. ${earlyRoutingPaymentStep} without chaining, or if early routing fails, routing starts at first fill. authorize never returns aliases to mcp. then use manage_vault_items action "invoke" with operation "fill" when advertised, with browser_id, exact current page_url on spec.merchant_url's origin, and ordered field/selector bindings, never values. full mode can fill number, expiration, and cvc; cvc_only fills only cvc for a card the merchant already holds. fill never submits checkout or proves payment.`,
  "while a vgs payment window is open, all browser egress uses the vgs outbound proxy and aliases can be substituted at any destination the browser sends them to, not only the intended field. use an isolated browser only on the intended merchant origin, do not navigate elsewhere, and release or delete it promptly after checkout. an expired or declined card requires the trusted backend to collect a fresh cvc alias and create a new item. KERNEL does not observe the merchant outcome, so reconcile it before any further attempt and never retry an uncertain authorization or checkout.",
];

const kernelSupportGuidance =
  "non-restartable recovery_required: do not retry the payment operation. with user confirmation, attempt deletion only to abandon eligible issuance recovery, then create a new purchase under a new key and obtain separate approval; deletion is never proof that the original payment did not occur. recovery while reporting a merchant transaction cannot be deleted: contact support@kernel.sh privately with project, vault, item key, status_reason and relevant event timestamps (never card data, api keys or capability urls).";

const kernelWalletGuidance =
  'new KERNEL wallets are connected and empty, without an action. use manage_vault_wallets action "add_payment_method" to enroll a card, "payment_methods" to see cards, or "remove_payment_method" to remove one when advertised. the wallet remains connected even with no cards. share card_enrollment and spend_approval links only with the intended user privately, and card_ingest links only with the trusted issuer backend; never open or log them. only wallets created before add_payment_method have a default card (id "card", is_default=true); if it is awaiting enrollment, its card_enrollment action is on the payment method, not the wallet. pending_authorization, degraded, and reconnect_required are legacy wallet states awaiting an operator upgrade; reads preserve state, and payments and deletion are refused until the upgrade. a purchase_unresolved error blocks removal; removal_pending refuses payments after an uncertain removal, so retry manage_vault_wallets action "remove_payment_method" only when advertised. recovery_required after uncertain enrollment may be removable; an unreadable stored card can refuse removal and requires private support. check status_reason. payment_methods eligibility is advisory. network_token_pending, network_token_unsupported, or network_token_failed normally means do not authorize, unless the returned capability and advertised flow explicitly support delivery without a network token. for network_token_pending, re-check later at most once in this attempt. if still ineligible or unknown, ask the cardholder before enrolling a different card; do not poll indefinitely or replay an uncertain purchase.';

const linkWalletBalanceGuidance =
  'payment_methods is live provider data. a stored-value method such as Link balance has type balance and may include balance.available; amount is in the currency\'s smallest unit and currency is a lowercase iso 4217 code. available is absent when the provider did not report it, and KERNEL never stores the balance. when link_balance_setup is advertised, call manage_vault_wallets action "link_balance_setup", or manage_vault_items action "invoke" with operation "link_balance_setup"; the suggested balance and threshold do not remove the approval requirement from KERNEL cards.';

const kernelRefreshedLinkWalletGuidance =
  "this imported link wallet uses token_refresh kernel (the default): KERNEL owns and rotates the refresh token after import, so the customer backend must stop refreshing that grant. if the grant later becomes unusable, do not replace tokens on this wallet through mcp. obtain a fresh grant in the trusted backend and create a new wallet key for new payments only, while retaining unresolved old payments for reconciliation.";

const customerRefreshedLinkWalletGuidance =
  "this imported link wallet uses token_refresh customer: the trusted backend keeps and rotates the refresh token, while KERNEL stores only the current access token and never refreshes or revokes the grant. before each step that reaches link, such as creating, authorizing, or filling a card, the backend replaces the token through the KERNEL api. update_access_token is intentionally unavailable through mcp because it takes a secret; never ask for the token in chat. when link rejects the stored token, update it and retry only the same provider step that did not start; never replay an uncertain payment.";

const kernelEarlyRouting =
  `for cards that require a fresh cvc on an encrypting card form, KERNEL tries to route the browser named by browser_id through the vault proxy as soon as the card is ready. ${earlyRoutingPaymentStep} other cards and any whose early routing fails are routed at first fill.`;

const kernelPaymentMethodCardGuidance =
  `this wallet-funded KERNEL card requires merchant_country for visa purchases. state.source is payment_method when present. state.payment_method_id identifies the method bound at creation; funding_status unavailable blocks authorization, fill, and confirmation while removal or recovery is in progress, and removed means this purchase needs a new item funded by another method. after explicit user approval, use manage_vault_cards action "authorize" or manage_vault_items action "invoke" with operation "authorize" only when advertised, passing browser_id (and no page_url) on initial authorization for the vault-attached browser that will pay; re-checking an already-dispatched pending authorization needs no inputs (follow available_operations[].description). visa or an alias-mode card may return a spend_approval action for the cardholder. ${kernelEarlyRouting} attach the vault at browser creation, then use manage_vault_items action "invoke" with operation "fill" when advertised, with browser_id, exact current https top-level page_url on spec.merchant_url's origin, and ordered field/selector bindings for number, expiration (format "MM/YY" or "MM/YYYY"), cvc, exp_month, and exp_year. fill delivers card details for only a few minutes, so submit checkout promptly; repeated fill is safe and never submits checkout. after fresh security-code collection, fill an alias-mode card before expires_at, normally 5 or 15 minutes later depending on the storage backend. an expired alias card requires a new purchase. wallet-funded KERNEL cards store no billing details: billing_* fields fail with 400 field_unavailable before any write; enter billing name/zip on the merchant page. fill does not prove payment. after failed or unknown fill, inspect the browser page and item state, fix the cause, then it is safe to retry the field write, not authorization, checkout, or transaction reporting. KERNEL cards cannot be updated. after user confirmation, delete only if the api permits it and create a new item under a new key for a new purchase; deletion is never proof that the original payment did not occur.`;

const kernelSingleUseCardGuidance =
  "this KERNEL card has state.source single_use_card. it was created through the KERNEL api with caller-supplied card details; mcp intentionally cannot create one because raw number, cvc, and expiry are secrets. it is ready on creation, supports only advertised fill, and is not funded by a wallet payment method, so do not authorize or confirm it. attach the vault at browser creation and fill only on an https page whose registrable domain matches spec.merchant_url, including its subdomains. fill does not consume the card and may include billing_* fields that were supplied with it. spec.expires_at is in UTC. it defaults to two hours after creation, capped at the end of the card expiry month. a requested expiry must be in the future, no more than 24 hours after creation, and no later than the end of the card expiry month. after expiry fill is refused and KERNEL deletes the stored details shortly afterward. deleting the card, wallet, or vault deletes them immediately. amount, currency, and merchant metadata are recorded but not enforced. never ask the user for the card details in chat, and reconcile the merchant outcome before attempting another payment.";

const kernelPaymentRequestGuidance =
  'this KERNEL payment_request is one live purchase bound to spec.payment_method_id. the method had to be active and eligible when created; state.payment_method_id never changes. state.funding_status unavailable means the method is being removed or needs recovery, so authorization, fill, and confirmation are refused until it recovers. removed means the purchase can no longer be paid; create a new purchase with another active method rather than switching this item. after explicit user approval, use manage_vault_items action "invoke" with operation "authorize" when advertised, passing browser_id (and no page_url) on initial authorization for the vault-attached browser that will pay (re-checking an already-dispatched pending authorization needs no inputs; follow available_operations[].description), complete any spend_approval action privately, then use advertised fill on spec.merchant_url\'s origin and submit checkout yourself. payment details are never returned. updates must remain the same payment_request type and cannot change funding after the api has bound the purchase.';

const kernelTerminalGuidance =
  "merchant decline: report the observed DECLINED outcome when confirm_transaction is advertised. expired approval link or code before checkout: do not submit. if checkout was submitted, reconcile and report the observed outcome first (reporting may remain available after expiry). if never submitted, or after a confirmed decline, with user confirmation delete only if the api permits it and create one new card under a new key for a new purchase; ask for a different card or merchant after decline. unknown outcome: ask the user to check the merchant order page, email or statement and report only after they confirm; never guess or repeat checkout.";

const kernelTransactionGuidance =
  'after the user submits merchant checkout and its outcome is observed, report one observed outcome with manage_vault_items action: "invoke", operation: "confirm_transaction", only when advertised. inputs: status (APPROVED|DECLINED|PENDING|ERROR|CANCELLED), transaction_type (PURCHASE|AUTHORIZATION|CAPTURE|REFUND|REVERSAL|VERIFICATION|CHARGEBACK|FRAUD), amount (integer minor units 0..1000000, no more than approved), currency (3-letter ISO code matching approval, e.g. USD or usd; normalized to uppercase), occurred_at (RFC3339). no additional properties beyond the documented inputs. KERNEL records alias-card outcomes without contacting the issuer. PENDING means the merchant explicitly confirms an accepted transaction is pending; ERROR means an explicit merchant transaction error, not transport loss or an ambiguous processing page. these are final reports, not polling states. unknown means no reliable merchant outcome: ask the user to check order confirmation, merchant account or statement, then report the confirmed outcome even after card expiry. fill never proves success. if reporting fails or the response is lost, re-get; send the identical observed report once more only if confirm_transaction is freshly advertised. otherwise observe state/events: it may be recorded, in flight or in recovery. never repeat merchant checkout.';

const kernelPaymentRequestTerminalGuidance = kernelTerminalGuidance.replace(
  "create one new card under a new key",
  "create one new payment_request under a new key",
);
const kernelPaymentRequestTransactionGuidance =
  kernelTransactionGuidance.replace(
    "even after card expiry",
    "even after payment_request expiry",
  );

const kernelVerificationGuidance =
  "only when a recovery_required KERNEL card or payment_request advertises restart_verification, after explicit user approval each time invoke it with manage_vault_items and no inputs. it rotates the spend_approval link locally, without a provider call or spend consent, only after a classified initial attestation failure with proof no intent was dispatched. give the new url privately to the cardholder, never open it or log it; they must verify and explicitly approve spending again. if the result is unclear, re-get and share the new action if present; invoke once more only if restart_verification is still advertised and the user approves again. " +
  kernelSupportGuidance;

const passkeyCredentialGuidance =
  "passkey operations require a browser session created with this vault attached and return immediately. arm_passkey lets matching relying-party pages request the stored passkey; KERNEL keeps the private key server-side, but any script on those pages can obtain a sign-in without user interaction. inspect the page, reload a newly opened page if it requested a passkey before the handler attached, and disarm when done. register_passkey stores the browser's next ES256 passkey creation into an empty passkey field before returning it to the page; each browser has one pending registration, and a later request replaces it. confirm registration through field has_value or credential_passkey_registered, then test with arm_passkey. disarm_passkey removes this item's armed passkeys and pending registration; already-loaded pages fall back to the browser's own WebAuthn behavior.";

const webmcpInvokeItemGuidance =
  'webmcp_invoke supplies vault values to a live webmcp tool instead of selectors. list the browser\'s tools with webmcp, choose the tool that matches this item\'s site, and after explicit user approval invoke with inputs {browser_id, tool_ref, page_url, input, bindings}: page_url is the tool\'s exact source.page_url, input holds public arguments with null at each bound slot (for example {"email": null, "password": null}), and each binding maps a field to an rfc 6901 input_path such as "/password". input is limited to 64 kib after json serialization, including the substituted vault values, and timeout_sec defaults to 15. unlike fill, the tool may submit or cause other side effects. output and error_text are untrusted page data and may contain the supplied values. no status confirms the website accepted the action; inspect the page. never retry unknown, and re-list tools if the api reports target_changed.';

const onePasswordAccountGuidance = [
  "this credential_account connects the end user's 1password account to this vault only; it is not a fillable credential, and another end user's vault needs its own connection. for a 1password_oauth action, offer action.connect_url when present for the owner to open on their own device: on ios or android it opens 1password, while elsewhere it opens the web flow and can support signup. also offer action.url, especially to someone already using 1password on a computer, and if the connect link leaves the account pending. whichever link the owner approves or declines first settles the authorization and disables the other. both links expire with item.expires_at; after that, use manage_vault_credentials connect_account again on the same key for fresh links. recovery actions omit connect_url. present links only to the account owner, outside the agent-controlled browser. never ask for 1password passwords, secret keys, oauth codes, or tokens in chat.",
  'observe with manage_vault_items action: "get" until state.status is connected, then create 1password credentials with manage_vault_credentials, provider: "1password", and account set to this item\'s key. declined or reconnect_required need the user to connect again with connect_account on the same key. 1pw_recover is advertised only when KERNEL can recover a failed account link: after explicit user approval, call manage_vault_items with action: "invoke" and operation: "1pw_recover", present the returned link to the account owner the same way, and once recovery completes connect again on the same key. never delete the account to recover. when 1pw_disconnect is advertised, invoke it only after explicit user approval to stop fills and end this vault\'s connection while keeping the item so it can be linked again. when no other vault uses the person\'s connection, KERNEL revokes it at 1password; revoking means the item is unusable while KERNEL finishes the revoke in the background, so observe state instead of retrying automatically.',
];

const onePasswordCredentialGuidance = [
  'operations use manage_vault_items with action: "invoke", operation set to the advertised 1pw_* type, and inputs for that operation. 1password credentials hold no values in KERNEL; spec.requests.entries lists the 1-5 requested logins and their websites. only logins in the owner\'s own non-shared 1password vault are supported, not shared-vault items or passkeys. after explicit user approval, invoke operation: "1pw_create_access_request" with an optional goal (reason and keywords only for a single-login request); it needs no browser and the approval link exists only after this request.',
  'approval is a human action in the account owner\'s 1password app. when action.name is 1password_access_approval with a url, give that onepassword:// link unmodified only to the account owner, in a private surface outside the agent-controlled browser, to open on a device with the 1password app; they choose the login and approve or deny there. the link grants nothing until they approve, but it identifies the request: never open it in a browser, decode it, post it where others can see it, or approve on their behalf. without a url, mcp received no native link: tell the owner the approval link is unavailable and do not request again while pending. invoke operation: "1pw_access_request_status" to observe the decision; it needs no browser, only reads status, and needs no user approval. KERNEL paces fresh checks from the first status call (immediate, then every 2 seconds, slowing to 10 and 20 seconds); a call may wait up to 20 seconds for its first scheduled check and 1password rate limits return retry-after. after 3 minutes the approval prompt has closed: ask whether the owner approved and check once more, or create a new request only when advertised. mcp intentionally omits access_request_reference because it carries the same sensitive request capability as the native url; mobile apps that need it must use the direct api/sdk and keep it out of logs. do not issue a second request while an approval action or 1pw_access_request_status is present.',
  "declined means the owner denied the request: do not request again unless they ask, and offer KERNEL-hosted collection instead. expired returns the item to pending_authorization so access may be requested again; unknown is treated as failed. if the item is pending_authorization with no action and 1pw_create_access_request is advertised again, the earlier request finished without a usable login or its 3-minute status window passed: tell the owner the status_reason and, with their approval, request access once more. failed is a confirmed failure: read status_reason, then ask the end-user before deleting and recreating this credential for at most one new request, or offer KERNEL-hosted collection. if the item stays pending_authorization with no action and no advertised operations, first check that the credential_account named by spec.account is connected; if it is, a request may already have reached 1password: stop, tell the owner to check 1password, and do not delete or recreate the item on your own to retry. whatever the status, when the end-user asks for a new request, for example because they missed the approval prompt, delete and recreate this credential for one new request.",
  'when ready, create a browser with this vault attached (KERNEL loads the 1password extension into it on demand) and invoke operation: "1pw_fill" with inputs {browser_id, page_url}, where page_url is the exact current top-level url. the 1password extension decides whether an approved login matches the page and refuses pages that do not. when several entries are approved and the page origin does not identify exactly one, ask the owner which one to use and add entry_id from state.access_request entries; never guess. if several open pages have the same page_url, also pass target_id from execute_playwright_code tab.target_id; KERNEL verifies that page still has page_url and brings it to the front before filling. the extension selects fields and submits; you cannot supply selectors or values. follow the resulting fill guidance before retrying.',
];

const onePasswordStoredTokenGuidance =
  "this credential has no account: it uses a customer-supplied 1password access token stored encrypted by KERNEL, and spec.access_token_expires_at is optional expiry metadata. the integrating developer creates it, may import an access request already approved with the same token and integration key so the item starts ready without a new request, and replaces the token through the KERNEL api. those writes and 1pw_update_access_token are not available through mcp. mcp does not accept the access token, integration key, approved access-request id, request entry ids, or resolved credential references. the api can return granted references in state.access_request.resolved for direct 1password sdk use, but mcp intentionally omits them because it does not expose the matching secrets; use the advertised 1pw_fill operation instead. never ask for or accept 1password tokens, integration keys, or resolved references in chat. while the token is expired, request and fill are unavailable.";

const managedAuthCredentialGuidance = [
  "this credential references the hosted login agent connection in spec.connection_id and stores no values of its own. it reads that connection's saved KERNEL credential at fill time, so saved-credential changes apply immediately. state.fields lists only the names and types of currently usable fields; values are never returned.",
  "ready means the connection has a saved KERNEL credential, not that login succeeded. a connection that needs reauthentication can remain ready; an authenticated connection without a saved credential does not qualify. unavailable means the connection was deleted, its credential was removed or emptied, or it moved to an external provider; inspect status_reason and manage the connection with manage_auth_connections.",
  "there is no collection form and this vault item cannot be updated. create it with manage_vault_credentials provider managed_auth and a connection_id from manage_auth_connections in the same project. invoke only advertised operations with a browser created with this vault attached. fill uses the current saved values, and a totp field produces a current code rather than exposing its seed.",
];

// The API's error already says what happened and what to do next. The only
// text added here is for a request that got no response at all.
function noResponseNote(error: unknown, operationSubmitted: boolean) {
  if (!(error instanceof APIError) || typeof error.status === "number")
    return undefined;
  return operationSubmitted
    ? "no response was received from the api after the operation was submitted."
    : "no response was received from the api.";
}

// Kernel-hosted action URLs are bearer capabilities; upstream error text is not
// trusted to omit them. Status, code, Retry-After, and the redacted message
// pass through as returned.
export function throwKernelVaultError(
  tool: string,
  action: string,
  error: unknown,
  operationSubmitted = false,
  additionalNote?: string,
): never {
  const status = error instanceof APIError ? error.status : undefined;
  const code =
    error instanceof APIError &&
    error.error &&
    "code" in error.error &&
    typeof error.error.code === "string" &&
    /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(error.error.code)
      ? error.error.code
      : undefined;
  const retryAfter =
    error instanceof APIError ? error.headers?.get("retry-after") : undefined;
  const retryAfterNote =
    retryAfter &&
    (/^\d+$/.test(retryAfter) || !Number.isNaN(Date.parse(retryAfter)))
      ? `retry-after: ${retryAfter}. `
      : "";
  const note = [noResponseNote(error, operationSubmitted), additionalNote]
    .filter((value): value is string => value !== undefined)
    .join(" ");
  throwToolError(
    tool,
    action,
    error,
    note || undefined,
    `${status !== undefined ? `http status: ${status}. ` : ""}${code ? `api code: ${code}. ` : ""}${retryAfterNote}${error instanceof APIError && typeof error.error?.message === "string" ? error.error.message.replace(/https?:\/\/\S+/gi, "[redacted url]") : "request failed."}`,
  );
}

export function throwLinkAuthorizeError(
  tool: string,
  action: string,
  error: unknown,
  operationSubmitted = false,
): never {
  const code = error instanceof APIError ? apiErrorCode(error) : undefined;
  if (code && (linkCheckoutErrorCodes as readonly string[]).includes(code))
    throwToolError(
      tool,
      action,
      error,
      `no payment request was made. ${linkCheckoutRecovery}`,
    );
  throwVaultError(tool, action, error, operationSubmitted);
}

export function throwShopPayAuthorizeError(
  tool: string,
  action: string,
  error: unknown,
  operationSubmitted = false,
): never {
  const code = error instanceof APIError ? apiErrorCode(error) : undefined;
  throwKernelVaultError(
    tool,
    action,
    error,
    operationSubmitted,
    code && (linkCheckoutErrorCodes as readonly string[]).includes(code)
      ? `no payment request was made. ${shopPayCheckoutRecovery}`
      : undefined,
  );
}

export function throwVaultError(
  tool: string,
  action: string,
  error: unknown,
  operationSubmitted = false,
): never {
  throwToolError(
    tool,
    action,
    error,
    noResponseNote(error, operationSubmitted),
  );
}
