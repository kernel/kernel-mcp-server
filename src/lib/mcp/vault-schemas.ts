import { z } from "zod";
import { projectSelectionInputSchema } from "@/lib/mcp/project-selection";

// Fresh schemas per property keep tools/list contracts inline instead of emitting $refs.
export function vaultSelectorSchema() {
  return z
    .string()
    .regex(/^[a-zA-Z0-9._-]{1,255}$/)
    .refine(
      (value) => value !== "." && value !== "..",
      "invalid vault selector.",
    );
}

export const vaultProjectSchema = projectSelectionInputSchema({
  project:
    "optional project name or id. vaults are project-owned: omit to use the api's effective default project, not all projects. a project-scoped connection cannot select a different project.",
});

export const vaultItemSchema = {
  ...vaultProjectSchema,
  vault: vaultSelectorSchema().describe("vault id or immutable name."),
};

export function vaultKeySchema() {
  return vaultSelectorSchema().describe(
    "immutable item key within the vault, not the item id.",
  );
}
export const vaultProviderSchema = z.enum([
  "link",
  "agentcard",
  "kernel",
  "shop_pay",
]);
export const vaultWaitSchema = z
  .number()
  .int()
  .min(0)
  .max(60)
  .describe(
    "(get, events) one bounded server-side observation, in seconds (0-60). not supported for invoke, list, or delete; events ignores wait when include_deleted resolves a deleted item or vault. pending state is returned as-is; this never retries an operation or guarantees readiness. for credentials, wait observes required-value readiness, not edits to an already-ready item; compare version using get without wait.",
  )
  .optional();

const MAX_VAULT_WEBMCP_INPUT_BYTES = 64 * 1024;

export const webmcpInvokeInputsSchema = z
  .object({
    browser_id: z.string().min(1),
    tool_ref: z.string().min(1).max(128),
    page_url: z.string().min(1),
    input: z
      .record(z.string(), z.unknown())
      .refine(
        (value) =>
          Buffer.byteLength(JSON.stringify(value), "utf8") <=
          MAX_VAULT_WEBMCP_INPUT_BYTES,
      )
      .describe(
        "public tool arguments with null at each binding path. at most 64 kib after json serialization, including values substituted by the api; never include vault values here.",
      ),
    bindings: z
      .array(
        z
          .object({
            field: z.string().min(1),
            input_path: z.string().min(1),
            format: z.string().min(1).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(32),
    timeout_sec: z.number().int().min(1).max(120).default(15),
  })
  .strict();
export type WebmcpInvokeInputs = z.infer<typeof webmcpInvokeInputsSchema>;

// Mirrors FillVaultItemOperationRequest in the KERNEL API spec; `type` is set by the tool.
export const fillInputsShape =
  "{ browser_id, page_url?, fields?: [{ field, selector, format? }], timeout_ms? }";

export const fillInputsSchema = z
  .object({
    browser_id: z.string().min(1),
    page_url: z.url({ protocol: /^https?$/ }).optional(),
    fields: z
      .array(
        z
          .object({
            field: z.string().min(1),
            selector: z.string().min(1),
            format: z.enum(["MM/YY", "MM/YYYY"]).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(32)
      .optional(),
    timeout_ms: z
      .number()
      .int()
      .min(1)
      .max(30000)
      .describe(
        "deprecated compatibility field; accepted and forwarded, but ignored by the api. fill has no operation deadline and adapts typing pace to value length.",
      )
      .optional(),
  })
  .strict();
export type FillInputs = z.infer<typeof fillInputsSchema>;

// Mirrors AuthorizeVaultItemOperationRequest. Link and Shop Pay take paired
// final-checkout context (or neither); Kernel cards/payment requests and VGS
// cards require browser_id on initial authorization (never page_url) and need
// no inputs when re-checking pending authorization; other providers use no
// checkout context. Provider-specific validation happens after item lookup.
export const authorizeInputsShape =
  "{} or { browser_id } or { browser_id, page_url }";

export const authorizeInputsSchema = z
  .object({
    browser_id: z.string().min(1).optional(),
    page_url: z
      .string()
      .regex(/^https:\/\/[^/?#@*\s]+(?:[/?#][^\s]*)?$/)
      .optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.page_url === undefined || value.browser_id !== undefined,
    {
      path: ["browser_id"],
    },
  );
export type AuthorizeInputs = z.infer<typeof authorizeInputsSchema>;

export const onePasswordFillInputsShape =
  "{ browser_id, page_url, entry_id?, target_id?, timeout_ms? }";

export const onePasswordFillInputsSchema = z
  .object({
    browser_id: z.string().min(1),
    page_url: z.url(),
    entry_id: z.string().min(1).optional(),
    target_id: z.string().min(1).optional(),
    timeout_ms: z.number().int().min(1).max(30000).optional(),
  })
  .strict();
export type OnePasswordFillInputs = z.infer<typeof onePasswordFillInputsSchema>;

export const passkeyOperationTypes = [
  "arm_passkey",
  "register_passkey",
  "disarm_passkey",
] as const;
export type PasskeyOperation = (typeof passkeyOperationTypes)[number];
const passkeyOperationTypeSet: ReadonlySet<string> = new Set(
  passkeyOperationTypes,
);

export function isPasskeyOperation(value: string): value is PasskeyOperation {
  return passkeyOperationTypeSet.has(value);
}

export const passkeyInputsShape = "{ browser_id, field? }";

export const passkeyInputsSchema = z
  .object({
    browser_id: z.string().min(1),
    field: z.string().min(1).max(64).optional(),
  })
  .strict();
export type PasskeyInputs = z.infer<typeof passkeyInputsSchema>;

export const addPaymentMethodInputsShape =
  '{ enrollment?: "hosted" | "server" }';
export const addPaymentMethodInputsSchema = z
  .object({
    enrollment: z
      .enum(["hosted", "server"])
      .describe(
        "hosted (default) returns a card_enrollment link for the cardholder. server returns a short-lived card_ingest url for the card issuer's backend.",
      )
      .optional(),
  })
  .strict();
export type AddPaymentMethodInputs = z.infer<
  typeof addPaymentMethodInputsSchema
>;

export const removePaymentMethodInputsShape = "{ payment_method_id }";
export const removePaymentMethodInputsSchema = z
  .object({
    payment_method_id: z.string().min(1).max(128),
  })
  .strict();
export type RemovePaymentMethodInputs = z.infer<
  typeof removePaymentMethodInputsSchema
>;

export const linkBalanceSetupInputsShape =
  "{ desired_balance_amount?, desired_transaction_limit? }";
export const linkBalanceSetupInputsSchema = z
  .object({
    desired_balance_amount: z
      .number()
      .int()
      .safe()
      .min(100)
      .multipleOf(100)
      .optional(),
    desired_transaction_limit: z
      .number()
      .int()
      .safe()
      .min(100)
      .max(50000)
      .multipleOf(100)
      .optional(),
  })
  .strict();
export type LinkBalanceSetupInputs = z.infer<
  typeof linkBalanceSetupInputsSchema
>;

// Names the offending top-level key, never a value or nested key, and shows the shape
// the API accepts.
function operationInputsIssueMessage(
  operation: string,
  shape: string,
  error: z.ZodError,
) {
  const unknownKeys = error.issues.flatMap((issue) =>
    issue.code === "unrecognized_keys" && issue.path.length === 0
      ? issue.keys
      : [],
  );
  const cause =
    unknownKeys.length > 0
      ? `unknown key ${unknownKeys.map((key) => JSON.stringify(key)).join(", ")} in ${operation} inputs`
      : `invalid ${operation} inputs (${topLevelIssueKeys(error).join(", ") || "inputs"})`;
  return `${cause}. expected ${shape}`;
}

export function fillInputsIssueMessage(error: z.ZodError) {
  return operationInputsIssueMessage("fill", fillInputsShape, error);
}

export function authorizeInputsIssueMessage(error: z.ZodError) {
  return `${operationInputsIssueMessage("authorize", authorizeInputsShape, error)}: page_url requires browser_id. link and shop pay require both together or neither; KERNEL cards/payment requests require browser_id on initial authorization without page_url (omit both when re-checking an already-dispatched pending authorization, following available_operations[].description), and vgs cards always require browser_id without page_url.`;
}

export function onePasswordFillInputsIssueMessage(error: z.ZodError) {
  return operationInputsIssueMessage(
    "1pw_fill",
    onePasswordFillInputsShape,
    error,
  );
}

export function passkeyInputsIssueMessage(
  operation: PasskeyOperation,
  error: z.ZodError,
) {
  return operationInputsIssueMessage(operation, passkeyInputsShape, error);
}

export function addPaymentMethodInputsIssueMessage(error: z.ZodError) {
  return operationInputsIssueMessage(
    "add_payment_method",
    addPaymentMethodInputsShape,
    error,
  );
}

export const onePasswordStatusInputsShape = "{ timeout_seconds? }";
export const onePasswordStatusInputsSchema = z
  .object({
    timeout_seconds: z
      .number()
      .int()
      .min(0)
      .max(120)
      .describe(
        "seconds to keep checking on 1password's paced schedule. the call still waits for its first scheduled check, at most 20 seconds, when that comes later. defaults to 10.",
      )
      .optional(),
  })
  .strict();
export type OnePasswordStatusInputs = z.infer<
  typeof onePasswordStatusInputsSchema
>;

export function onePasswordStatusInputsIssueMessage(error: z.ZodError) {
  return operationInputsIssueMessage(
    "1pw_access_request_status",
    onePasswordStatusInputsShape,
    error,
  );
}

export function removePaymentMethodInputsIssueMessage(error: z.ZodError) {
  return operationInputsIssueMessage(
    "remove_payment_method",
    removePaymentMethodInputsShape,
    error,
  );
}

export function linkBalanceSetupInputsIssueMessage(error: z.ZodError) {
  return operationInputsIssueMessage(
    "link_balance_setup",
    linkBalanceSetupInputsShape,
    error,
  );
}

const integer = () => z.number().int().safe();
const currency = () => z.string().regex(/^[A-Za-z]{3}$/);

export const confirmTransactionInputsShape =
  "{ status, transaction_type, amount, currency, occurred_at, order_id?, order_url?, failure_code? }";
export const confirmTransactionInputsSchema = z
  .object({
    status: z.enum(["APPROVED", "DECLINED", "PENDING", "ERROR", "CANCELLED"]),
    transaction_type: z.enum([
      "PURCHASE",
      "AUTHORIZATION",
      "CAPTURE",
      "REFUND",
      "REVERSAL",
      "VERIFICATION",
      "CHARGEBACK",
      "FRAUD",
    ]),
    amount: z.number().int().safe().min(0).max(1_000_000),
    currency: currency().transform((value) => value.toUpperCase()),
    occurred_at: z.string().datetime({ offset: true }),
    order_id: z.string().min(1).max(255).optional(),
    order_url: z.string().url().startsWith("https://").max(2048).optional(),
    failure_code: z
      .string()
      .regex(/^[a-z0-9_]{1,64}$/)
      .optional(),
  })
  .strict();
export type ConfirmTransactionInputs = z.infer<
  typeof confirmTransactionInputsSchema
>;

export function confirmTransactionInputsIssueMessage(error: z.ZodError) {
  return operationInputsIssueMessage(
    "confirm_transaction",
    confirmTransactionInputsShape,
    error,
  );
}

const kernelCurrency = () =>
  currency().describe(
    "iso 4217 code. supported: aud, brl, cad, chf, czk, dkk, eur, gbp, hkd, inr, jpy, krw, mxn, nok, nzd, pln, sek, sgd, usd, zar.",
  );
const kernelPaymentMethodID = () =>
  z
    .string()
    .min(1)
    .max(128)
    .describe("payment method id from the wallet's payment_methods expansion.");

export function providerConfigReferenceSchema() {
  return z
    .object({
      id: vaultSelectorSchema().optional(),
      name: vaultSelectorSchema().optional(),
    })
    .strict()
    .refine(
      (value) => (value.id !== undefined) !== (value.name !== undefined),
      "provide exactly one provider config id or name.",
    );
}

// Validation errors may name a top-level key, never rejected values or nested keys.
function topLevelIssuePath(issue: z.core.$ZodIssue) {
  return issue.path.slice(0, 1);
}

export function topLevelIssueKeys(error: z.ZodError) {
  return [
    ...new Set(
      error.issues.flatMap((issue) =>
        issue.code === "unrecognized_keys" && issue.path.length === 0
          ? issue.keys
          : [String(topLevelIssuePath(issue)[0] ?? "")],
      ),
    ),
  ].filter(Boolean);
}

// Preserve the advertised schema and parsed values, but never serialize rejected
// vault values or nested keys into MCP validation errors.
export function vaultToolInput<Shape extends z.ZodRawShape>(shape: Shape) {
  const schema = z.object(shape);
  return {
    "~standard": {
      ...schema["~standard"],
      vendor: "kernel",
      validate(value: unknown) {
        const result = schema.safeParse(value);
        if (result.success) return { value: result.data };
        return {
          issues: result.error.issues.map((issue) => ({
            message: "invalid vault tool input. check the documented schema.",
            path: topLevelIssuePath(issue),
          })),
        };
      },
    },
  };
}

export const providerCredentialsSchema = z
  .object({
    client_id: z.string().min(1).optional(),
    client_secret: z
      .string()
      .min(1)
      .describe(
        "write-only secret; supply through a trusted client, never chat.",
      )
      .optional(),
    publishable_key: z
      .string()
      .regex(/^pk_(live|test)_[A-Za-z0-9]+$/)
      .describe(
        "(link only) public stripe publishable key KERNEL sends when refreshing and revoking imported wallet grants. without it, imported wallets stop working when their access token expires.",
      )
      .optional(),
  })
  .strict();

// Keep provider specifications in sync with https://api.onkernel.com/spec.yaml.
const importedLinkAuthorizationSchema = z
  .object({
    method: z.literal("oauth"),
    client: z
      .object({
        type: z.literal("customer_managed"),
        provider_config: providerConfigReferenceSchema(),
      })
      .strict(),
    token_refresh: z
      .enum(["kernel", "customer"])
      .describe(
        "who refreshes the imported link grant. omit or use `kernel` for KERNEL-owned refresh-token rotation; use `customer` when the trusted backend keeps the refresh token and replaces access tokens through the KERNEL api. fixed at wallet creation.",
      )
      .optional(),
    tokens: z
      .object({
        access_token: z.string().min(1),
        refresh_token: z.string().min(1).optional(),
      })
      .strict()
      .describe(
        "write-only tokens from the imported grant. supply through a trusted backend, never chat. `token_refresh=kernel` (and the default when omitted) requires access_token and refresh_token; `token_refresh=customer` requires access_token only and rejects refresh_token.",
      ),
  })
  .strict()
  .superRefine(({ token_refresh, tokens }, ctx) => {
    const refreshOwner = token_refresh ?? "kernel";
    if (refreshOwner === "kernel" && tokens.refresh_token === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["tokens", "refresh_token"],
        message: "refresh_token is required when token_refresh is kernel",
      });
    }
    if (refreshOwner === "customer" && tokens.refresh_token !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["tokens", "refresh_token"],
        message: "refresh_token is not accepted when token_refresh is customer",
      });
    }
  });

export const linkWalletSpecSchema = z
  .object({
    provider: z.literal("link").optional(),
    authorization: z.union([
      z
        .object({
          method: z.literal("oauth"),
          client: z.object({ type: z.literal("kernel_managed") }).strict(),
        })
        .strict(),
      importedLinkAuthorizationSchema,
    ]),
  })
  .strict();

export const kernelWalletSpecSchema = z
  .object({ provider: z.literal("kernel").optional() })
  .strict();

export const shopPayWalletSpecSchema = z
  .object({
    provider: z.literal("shop_pay").optional(),
    authorization: z
      .object({
        method: z.literal("oauth"),
        client: z.object({ type: z.literal("kernel_managed") }).strict(),
      })
      .strict(),
  })
  .strict();

export const agentcardWalletSpecSchema = z
  .object({
    provider: z.literal("agentcard").optional(),
    provider_config: providerConfigReferenceSchema().optional(),
    user_id: z
      .string()
      .regex(/^usr_[A-Za-z0-9_]+$/)
      .describe(
        "existing agentcard user to import. with a customer-owned provider_config, KERNEL validates access with that config before creating the wallet and no prior organization enrollment is required. with KERNEL-managed credentials, the user must already be enrolled in this organization under the same configuration.",
      )
      .optional(),
  })
  .strict();

function linkTotalSchema() {
  return z
    .object({
      type: z.string(),
      display_text: z.string(),
      amount: integer().describe("integer minor currency units."),
    })
    .strict();
}

const linkLineItemSchema = z
  .object({
    name: z.string(),
    quantity: integer().min(1).optional(),
    unit_amount: integer().optional(),
    description: z.string().optional(),
    sku: z.string().optional(),
    url: z.string().optional(),
    image_url: z.string().optional(),
    product_url: z.string().optional(),
    totals: z.array(linkTotalSchema()).optional(),
  })
  .strict();

export const linkCardSpecSchema = z
  .object({
    provider: z.literal("link").optional(),
    wallet: vaultKeySchema(),
    payment_method_id: z
      .string()
      .min(1)
      .describe(
        "explicitly selected id from the wallet's payment_methods expansion.",
      ),
    amount: integer()
      .min(1)
      .max(50000)
      .describe(
        "integer minor currency units, maximum 50000. for recurring purchases, this is the spending limit per period rather than a lifetime total.",
      ),
    currency: currency(),
    merchant_name: z.string().min(1).max(255),
    merchant_url: z.string().url(),
    context: z.string().min(100),
    line_items: z.array(linkLineItemSchema).optional(),
    totals: z.array(linkTotalSchema()).optional(),
    metadata: z.record(z.string(), z.string()).optional(),
    recurring: z
      .object({
        interval: z.enum(["day", "week", "month", "year"]),
        interval_count: integer()
          .min(1)
          .describe("number of intervals per period; defaults to 1.")
          .optional(),
      })
      .strict()
      .describe(
        "recurring terms for a subscription or repeated purchase. the merchant schedules charges and amount is the per-period limit. the card remains ready between charges until deleted or expired; deleting it revokes future link charges but does not cancel the merchant subscription. terms cannot change after authorization.",
      )
      .optional(),
  })
  .strict();

const kernelPurchaseSpecShape = {
  provider: z.literal("kernel").optional(),
  wallet: vaultKeySchema(),
  amount: integer()
    .min(1)
    .max(1_000_000)
    .describe("integer minor currency units, maximum 1000000."),
  currency: kernelCurrency(),
  merchant_name: z.string().min(1).max(255),
  merchant_url: z
    .string()
    .url()
    .startsWith("https://")
    .describe(
      "merchant checkout url. fill is allowed only on this url's origin.",
    ),
  merchant_country: z
    .string()
    .regex(/^[A-Za-z]{2}$/)
    .describe("iso 3166-1 alpha-2 country code; required for visa purchases.")
    .optional(),
  merchant_category: z
    .string()
    .min(1)
    .max(255)
    .describe("actual merchant category; omit rather than invent.")
    .optional(),
  merchant_category_code: z
    .string()
    .regex(/^[0-9]{4}$/)
    .refine((value) => value !== "0000")
    .describe("actual merchant mcc; omit rather than invent.")
    .optional(),
};

export const kernelCardSpecSchema = z
  .object({
    ...kernelPurchaseSpecShape,
    payment_method_id: kernelPaymentMethodID()
      .describe(
        "wallet-scoped id from payment_methods. omit only to select the wallet's default card (id card); there is no fallback, and wallets without a default card require this id. the purchase stays bound to this method.",
      )
      .optional(),
  })
  .strict();

export const kernelPaymentRequestSpecSchema = z
  .object({
    ...kernelPurchaseSpecShape,
    payment_method_id: kernelPaymentMethodID().describe(
      "required wallet-scoped id from payment_methods. the method must be active and eligible; the purchase stays bound to it and cannot switch funding.",
    ),
  })
  .strict();

const shopPayTotalSchema = z
  .object({
    type: z
      .string()
      .min(1)
      .describe(
        "total category, such as subtotal, fulfillment, tax, discount, or total.",
      ),
    amount: integer().describe(
      "integer minor currency units; discounts are negative.",
    ),
  })
  .strict();

const shopPayLineItemSchema = z
  .object({
    name: z.string().min(1),
    quantity: integer().min(1),
    unit_amount: integer()
      .min(0)
      .describe("unit price in integer minor currency units."),
  })
  .strict();

export const shopPayCardSpecSchema = z
  .object({
    provider: z.literal("shop_pay").optional(),
    wallet: vaultKeySchema().describe("connected shop pay wallet item key."),
    payment_method_id: z
      .string()
      .min(1)
      .describe(
        "card id from the wallet's payment_methods expansion. omit to use the shopper's preferred card.",
      )
      .optional(),
    amount: integer()
      .min(1)
      .max(1_000_000)
      .describe(
        "shopper approval limit in integer minor currency units, maximum 1000000.",
      ),
    currency: z
      .string()
      .regex(/^[Uu][Ss][Dd]$/)
      .describe("shop pay accepts usd spend requests only."),
    merchant_name: z.string().min(1).max(255),
    merchant_url: z
      .string()
      .url()
      .startsWith("https://")
      .describe("merchant's https url."),
    merchant_country: z
      .string()
      .regex(/^[A-Za-z]{2}$/)
      .describe("iso 3166-1 alpha-2 country of the merchant.")
      .optional(),
    context: z
      .string()
      .min(100)
      .max(500)
      .describe("what is being bought and why, written for the shopper."),
    line_items: z.array(shopPayLineItemSchema).optional(),
    totals: z
      .array(shopPayTotalSchema)
      .min(1)
      .describe(
        "purchase totals. include exactly one positive total no greater than amount.",
      ),
  })
  .strict()
  .superRefine((spec, ctx) => {
    const totals = spec.totals.filter(({ type }) => type === "total");
    if (totals.length !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["totals"],
        message: 'must contain exactly one entry with type "total"',
      });
      return;
    }
    if (totals[0].amount <= 0 || totals[0].amount > spec.amount) {
      ctx.addIssue({
        code: "custom",
        path: ["totals"],
        message: "total must be positive and no greater than amount",
      });
    }
  });

export const agentcardCheckoutOriginSchema = z.string().refine((value) => {
  try {
    const url = new URL(value);
    const supportedProtocol =
      url.protocol === "https:" ||
      (url.protocol === "http:" && url.hostname === "localhost");
    return supportedProtocol && value === url.origin;
  } catch {
    return false;
  }
}, "expected a canonical https origin or localhost http origin without a path.");

const agentcardLineItemSchema = z
  .object({
    title: z.string().min(1),
    quantity: integer().min(1),
    unit_amount: integer()
      .min(0)
      .describe("price of one in minor currency units.")
      .optional(),
    amount: integer()
      .min(0)
      .describe(
        "line total in minor currency units; shown instead of unit_amount times quantity when both are set.",
      )
      .optional(),
    brand: z.string().optional(),
    options: z
      .string()
      .describe('selected options such as "Size S · Pink".')
      .optional(),
    image_url: z
      .string()
      .url()
      .startsWith("https://")
      .describe(
        "https product image url; unsupported image hosts are displayed without an image.",
      )
      .optional(),
  })
  .strict();

export const agentcardCardSpecSchema = z
  .object({
    provider: z.literal("agentcard").optional(),
    wallet: vaultKeySchema(),
    merchant: z.string().min(1).max(120),
    amount: integer().min(1).describe("integer minor currency units."),
    currency: currency(),
    checkout_origin: agentcardCheckoutOriginSchema
      .describe(
        "optional caller-declared checkout origin for eligible agentcard autopilot rule matching on non-prepared checkout authorizations. KERNEL forwards it without comparing it to the browser page. it does not enable autopilot or ensure payment success; omission retains the existing approval flow, and autopilot may fall back to user approval. prepared checkout uses preparation.merchant_origin.",
      )
      .optional(),
    card_id: z
      .string()
      .regex(/^vc_[A-Za-z0-9_]+$/)
      .describe(
        "optional funding card. omit for cardholder selection at approval.",
      )
      .optional(),
    line_items: z
      .array(agentcardLineItemSchema)
      .min(1)
      .max(20)
      .describe(
        "display-only cart shown above the approval total for an unprepared checkout. amounts are minor units and do not change what the cardholder approves or the processor charges. card updates replace the whole spec, so send the cart again for each checkout.",
      )
      .optional(),
    subtotal: integer()
      .min(0)
      .describe("cart subtotal in minor currency units; requires line_items.")
      .optional(),
    shipping: integer()
      .min(0)
      .describe("shipping charge in minor currency units; requires line_items.")
      .optional(),
    tax: integer()
      .min(0)
      .describe("tax in minor currency units; requires line_items.")
      .optional(),
    discount: integer()
      .min(0)
      .describe(
        "discount as a positive number of minor currency units; requires line_items.",
      )
      .optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (
      spec.line_items === undefined &&
      (spec.subtotal !== undefined ||
        spec.shipping !== undefined ||
        spec.tax !== undefined ||
        spec.discount !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["line_items"],
        message:
          "line_items is required with subtotal, shipping, tax, or discount",
      });
    }
  });

export const browserVaultsSchema = z
  .array(
    z
      .object({
        id: vaultSelectorSchema().optional(),
        name: vaultSelectorSchema().optional(),
      })
      .strict()
      .refine(
        (value) => (value.id !== undefined) !== (value.name !== undefined),
        "provide exactly one of id or name for each vault.",
      ),
  )
  .max(20)
  .refine(
    (values) =>
      new Set(values.map((value) => value.id ?? value.name)).size ===
      values.length,
    "duplicate vault references are not allowed.",
  )
  .describe(
    "(create only) project-owned vaults to attach, each with exactly one id or name; max 20. bindings are immutable and unavailable for pooled browsers. use a separate vault per end user. attaching grants access to all items, including items added later. credential fill writes real values into the page; it does not isolate them from an agent with browser access. passkey arm, registration, and disarm operations also require the item's vault to be attached to the browser session. link cards use fill, not aliases or egress substitution. agentcard aliases remain a separate, explicitly chosen egress path; never fall back to aliases after an uncertain fill.",
  )
  .optional();
