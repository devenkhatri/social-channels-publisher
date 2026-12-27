import { db, schema, checkpointDb } from "@/db";
import { eq, ne } from "drizzle-orm";
import { encrypt, decrypt } from "@/lib/crypto";

const ZERNIO_BASE_URL = process.env.ZERNIO_BASE_URL || "https://api.zernio.com/v2";

interface ZernioV2ErrorBody {
  error?: {
    code?: string;
    type?: string;
    message?: string;
    param?: string;
    issues?: Array<{ path?: string; code?: string; message?: string }>;
    retryable?: boolean;
    requestId?: string;
    docUrl?: string;
    details?: Record<string, any>;
  };
  message?: string;
}

/**
 * Formats a Zernio API v2 typed error response into a readable error message.
 */
function parseZernioError(res: Response, body: any, fallback: string): string {
  const errObj = body?.error;
  if (errObj && typeof errObj === "object") {
    const code = errObj.code ? `[${errObj.code}] ` : "";
    const msg = errObj.message || fallback;
    const reqId = errObj.requestId ? ` (requestId: ${errObj.requestId})` : "";
    return `${code}${msg}${reqId}`;
  }
  if (typeof errObj === "string" && errObj.trim()) {
    return errObj;
  }
  if (typeof body?.message === "string" && body.message.trim()) {
    return body.message;
  }
  return `${fallback} (HTTP ${res.status}${res.statusText ? `: ${res.statusText}` : ""})`;
}

/**
 * Fetches all pages from a cursor-paginated Zernio v2 list endpoint.
 * Note: v2 filtered lists may return fewer items than `limit` (or 0 items)
 * while `pagination.hasMore` is still true, so always follow `nextCursor`.
 */
async function fetchZernioAllPages(
  urlWithoutCursor: string,
  apiKey: string,
  options?: { cache?: RequestCache; signal?: AbortSignal }
): Promise<any[]> {
  const items: any[] = [];
  let cursor: string | null = null;
  const maxPages = 100;

  for (let i = 0; i < maxPages; i++) {
    const separator = urlWithoutCursor.includes("?") ? "&" : "?";
    const pageUrl: string = cursor
      ? `${urlWithoutCursor}${separator}cursor=${encodeURIComponent(cursor)}`
      : urlWithoutCursor;

    const res: Response = await fetch(pageUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      cache: options?.cache,
      signal: options?.signal,
    });

    if (!res.ok) {
      const errorBody = await res.json().catch(() => null);
      const err = new Error(
        parseZernioError(res, errorBody, `Zernio API request failed for ${urlWithoutCursor}`)
      ) as Error & { status?: number; code?: string };
      err.status = res.status;
      err.code = (errorBody as ZernioV2ErrorBody | null)?.error?.code;
      throw err;
    }

    const data: any = await res.json();
    const pageItems = Array.isArray(data)
      ? data
      : data?.data || data?.posts || data?.profiles || data?.accounts || [];
    items.push(...pageItems);

    const hasMore = Boolean(data?.pagination?.hasMore);
    const nextCursor: string | null = data?.pagination?.nextCursor || null;

    if (!hasMore || !nextCursor) {
      break;
    }
    cursor = nextCursor;
  }

  return items;
}

export interface ZernioConnectionView {
  id: string;
  connectionId: string;
  platform: string;
  username: string | null;
  displayName: string | null;
  profilePicture: string | null;
  profileUrl: string | null;
  isActive: boolean;
  platformStatus: string | null;
  followersCount: number | null;
}

export interface ZernioProfileView {
  id: string;
  profileId: string;
  name: string;
  isDefault: boolean;
  color: string | null;
  connectionsCount: number;
  availableChannels: string[];
  connections: ZernioConnectionView[];
  // Backward compatibility
  platform?: string;
  profileName?: string | null;
  profileAvatar?: string | null;
}

export interface ZernioAccountView {
  id: string;
  name: string;
  maskedApiKey: string;
  createdAt: string | null;
  availableChannels: string[];
  profiles: ZernioProfileView[];
}

/**
 * Lists all configured Zernio accounts with masked API keys, associated profiles, and active connections
 */
export async function getZernioAccounts(): Promise<ZernioAccountView[]> {
  const accounts = await db.select().from(schema.zernioAccounts);
  const profiles = await db.select().from(schema.zernioProfiles);
  const connections = await db.select().from(schema.zernioConnections);

  return accounts.map((acc) => {
    let plainKey = "";
    try {
      plainKey = decrypt(acc.apiKey);
    } catch {
      plainKey = "••••••••";
    }

    const maskedApiKey =
      plainKey.length > 8
        ? `${plainKey.slice(0, 4)}••••${plainKey.slice(-4)}`
        : "••••••••";

    const accountProfiles = profiles.filter((p) => p.zernioAccountId === acc.id);
    const accountConnections = connections.filter((c) => c.zernioAccountId === acc.id);

    const accNameLower = (acc.name || "").toLowerCase();
    const isBizAccount =
      accNameLower.includes("biz") ||
      accNameLower.includes("page") ||
      accNameLower.includes("company") ||
      accNameLower.includes("org");

    // Compute unique active channels across the account
    const availableChannels = Array.from(
      new Set(
        accountConnections
          .filter((c) => c.isActive === 1)
          .flatMap((c) => {
            const plat = c.platform.toLowerCase();
            const dispLower = (c.displayName || "").toLowerCase();
            const isOrgOrPage =
              plat === "linkedin_page" ||
              isBizAccount ||
              Boolean(c.connectionId?.includes("::")) ||
              dispLower.includes("page") ||
              dispLower.includes("company") ||
              dispLower.includes("technolabs");

            if (plat === "linkedin" || plat === "linkedin_page") {
              return isOrgOrPage ? ["linkedin_page", "linkedin"] : ["linkedin", "linkedin_page"];
            }
            return [plat];
          })
      )
    );

    return {
      id: acc.id,
      name: acc.name,
      maskedApiKey,
      createdAt: acc.createdAt,
      availableChannels,
      profiles: accountProfiles.map((p) => {
        const profileConns = accountConnections.filter(
          (c) => c.zernioProfileId === p.id
        );
        const profileChannels = Array.from(
          new Set(
            profileConns
              .filter((c) => c.isActive === 1)
              .flatMap((c) => {
                const plat = c.platform.toLowerCase();
                const dispLower = (c.displayName || "").toLowerCase();
                const isOrgOrPage =
                  plat === "linkedin_page" ||
                  isBizAccount ||
                  Boolean(c.connectionId?.includes("::")) ||
                  dispLower.includes("page") ||
                  dispLower.includes("company") ||
                  dispLower.includes("technolabs");

                if (plat === "linkedin" || plat === "linkedin_page") {
                  return isOrgOrPage ? ["linkedin_page", "linkedin"] : ["linkedin", "linkedin_page"];
                }
                return [plat];
              })
          )
        );

        return {
          id: p.id,
          profileId: p.profileId,
          name: p.profileName || "Default Profile",
          isDefault: Boolean(p.isDefault),
          color: p.color,
          connectionsCount: profileConns.length,
          availableChannels: profileChannels,
          connections: profileConns.map((c) => {
            const rawPlat = c.platform.toLowerCase();
            const dispLower = (c.displayName || "").toLowerCase();
            const isConnBiz =
              rawPlat === "linkedin_page" ||
              isBizAccount ||
              Boolean(c.connectionId?.includes("::")) ||
              dispLower.includes("page") ||
              dispLower.includes("company") ||
              dispLower.includes("technolabs");
            const effectivePlatform =
              rawPlat === "linkedin" && isConnBiz ? "linkedin_page" : c.platform;

            return {
              id: c.id,
              connectionId: c.connectionId,
              platform: effectivePlatform,
              username: c.username,
              displayName: c.displayName,
              profilePicture: c.profilePicture,
              profileUrl: c.profileUrl,
              isActive: Boolean(c.isActive),
              platformStatus: c.platformStatus,
              followersCount: c.followersCount,
            };
          }),
          // Backward-compat fields
          platform: profileChannels[0] || p.platform || "profile",
          profileName: p.profileName,
          profileAvatar: p.profileAvatar,
        };
      }),
    };
  });
}

/**
 * Adds a new Zernio account with encrypted API key
 */
export async function addZernioAccount(
  name: string,
  apiKey: string
): Promise<{ id: string; name: string }> {
  if (!name.trim() || !apiKey.trim()) {
    throw new Error("Account name and API key are required.");
  }

  const id = crypto.randomUUID();
  const encryptedKey = encrypt(apiKey.trim());

  await db.insert(schema.zernioAccounts).values({
    id,
    name: name.trim(),
    apiKey: encryptedKey,
  });

  // Attempt automatic profile discovery
  try {
    await discoverProfiles(id);
  } catch (err) {
    console.warn(
      "Initial profile discovery failed, can be refreshed later:",
      err
    );
  }

  checkpointDb();

  return { id, name: name.trim() };
}

/**
 * Deletes a Zernio account and cascades to associated profiles and connections
 */
export async function deleteZernioAccount(id: string): Promise<void> {
  await db
    .delete(schema.zernioConnections)
    .where(eq(schema.zernioConnections.zernioAccountId, id));
  await db
    .delete(schema.zernioProfiles)
    .where(eq(schema.zernioProfiles.zernioAccountId, id));
  await db
    .delete(schema.zernioAccounts)
    .where(eq(schema.zernioAccounts.id, id));
  checkpointDb();
}

/**
 * Gets the decrypted API key for a given Zernio account ID
 */
export async function getDecryptedApiKey(accountId: string): Promise<string> {
  const acc = await db
    .select()
    .from(schema.zernioAccounts)
    .where(eq(schema.zernioAccounts.id, accountId));

  if (acc.length === 0) {
    throw new Error(`Zernio account ${accountId} not found.`);
  }

  return decrypt(acc[0].apiKey);
}

/**
 * Tests connection with Zernio API using the given API key
 */
export async function testZernioConnection(apiKey: string): Promise<{
  valid: boolean;
  message: string;
  profilesCount?: number;
  connectionsCount?: number;
  availableChannels?: string[];
}> {
  try {
    const [profilesResult, accountsResult] = await Promise.allSettled([
      fetchZernioAllPages(`${ZERNIO_BASE_URL}/profiles?limit=100`, apiKey),
      fetchZernioAllPages(
        `${ZERNIO_BASE_URL}/accounts?limit=100&include=metadata,profile`,
        apiKey
      ),
    ]);

    const profilesStatus =
      profilesResult.status === "rejected" ? (profilesResult.reason as any)?.status : 200;
    const accountsStatus =
      accountsResult.status === "rejected" ? (accountsResult.reason as any)?.status : 200;

    if (
      profilesStatus === 401 ||
      profilesStatus === 403 ||
      accountsStatus === 401 ||
      accountsStatus === 403
    ) {
      return { valid: false, message: "Invalid Zernio API key (Unauthorized)" };
    }

    if (profilesResult.status === "rejected" && accountsResult.status === "rejected") {
      return {
        valid: false,
        message:
          (profilesResult.reason as any)?.message ||
          (accountsResult.reason as any)?.message ||
          "Failed to connect to Zernio API",
      };
    }

    const profilesList = profilesResult.status === "fulfilled" ? profilesResult.value : [];
    const accountsList = accountsResult.status === "fulfilled" ? accountsResult.value : [];
    const profilesCount = profilesList.length;
    const connectionsCount = accountsList.length;
    const channels: string[] = [];

    accountsList.forEach((acc: any) => {
      const rawPlatform = (acc.platform || "").toLowerCase();
      const normPlatform = rawPlatform === "x" ? "twitter" : rawPlatform;
      if (normPlatform && !channels.includes(normPlatform)) {
        channels.push(normPlatform);
      }
      if (rawPlatform === "linkedin") {
        const hasOrgs =
          (Array.isArray(acc.metadata?.availableOrganizations) &&
            acc.metadata.availableOrganizations.length > 0) ||
          acc.metadata?.accountType === "organization";
        if (hasOrgs && !channels.includes("linkedin_page")) {
          channels.push("linkedin_page");
        }
      }
    });

    const channelsText =
      channels.length > 0
        ? ` (${channels.map((c) => c.charAt(0).toUpperCase() + c.slice(1)).join(", ")})`
        : "";

    return {
      valid: true,
      message: `Connected successfully! Found ${profilesCount} profile(s) with ${connectionsCount} active connection(s)${channelsText}.`,
      profilesCount,
      connectionsCount,
      availableChannels: channels,
    };
  } catch (error: any) {
    return {
      valid: false,
      message: `Failed to connect to Zernio API: ${error?.message || "Network error"}`,
    };
  }
}

export interface DiscoveryResult {
  profilesCount: number;
  connectionsCount: number;
  availableChannels: string[];
}

/**
 * Discovers connected social profiles and active connections for a Zernio account and stores them in DB
 */
export async function discoverProfiles(accountId: string): Promise<DiscoveryResult> {
  const apiKey = await getDecryptedApiKey(accountId);

  const existingAcc = await db
    .select()
    .from(schema.zernioAccounts)
    .where(eq(schema.zernioAccounts.id, accountId));
  const accountNameLower = (existingAcc[0]?.name || "").toLowerCase();
  const isBizAccount =
    accountNameLower.includes("biz") ||
    accountNameLower.includes("page") ||
    accountNameLower.includes("company") ||
    accountNameLower.includes("org");

  // Fetch both /v2/profiles and /v2/accounts (with metadata & profile included) concurrently
  const [profilesResult, accountsResult] = await Promise.allSettled([
    fetchZernioAllPages(`${ZERNIO_BASE_URL}/profiles?limit=100`, apiKey),
    fetchZernioAllPages(
      `${ZERNIO_BASE_URL}/accounts?limit=100&include=metadata,profile`,
      apiKey
    ),
  ]);

  if (profilesResult.status === "rejected" && accountsResult.status === "rejected") {
    throw new Error(
      `Failed to fetch profiles/accounts from Zernio: ${
        (profilesResult.reason as any)?.message || (accountsResult.reason as any)?.message
      }`
    );
  }

  let rawProfiles: any[] = profilesResult.status === "fulfilled" ? profilesResult.value : [];
  const rawAccounts: any[] = accountsResult.status === "fulfilled" ? accountsResult.value : [];

  // If /profiles is empty but /accounts has connections, synthesize a default profile
  if (rawProfiles.length === 0 && rawAccounts.length > 0) {
    rawProfiles = [
      {
        id: "default-profile",
        name: "Default Profile",
        isDefault: true,
      },
    ];
  }

  // Remove existing connections and profiles for this account to keep fresh sync
  await db
    .delete(schema.zernioConnections)
    .where(eq(schema.zernioConnections.zernioAccountId, accountId));
  await db
    .delete(schema.zernioProfiles)
    .where(eq(schema.zernioProfiles.zernioAccountId, accountId));

  let insertedProfilesCount = 0;
  let insertedConnectionsCount = 0;
  const discoveredChannels = new Set<string>();
  const assignedAccountIds = new Set<string>();

  for (const p of rawProfiles) {
    const zernioProfileId = String(p.id || p._id || p.profileId);
    const profileInternalId = crypto.randomUUID();
    const profileName = p.name || p.displayName || "Default Profile";
    const isDefault = p.isDefault ? 1 : rawProfiles.length === 1 ? 1 : 0;
    const color = p.color || null;

    await db.insert(schema.zernioProfiles).values({
      id: profileInternalId,
      zernioAccountId: accountId,
      platform: "profile",
      profileId: zernioProfileId,
      profileName,
      profileAvatar: null,
      isDefault,
      color,
    });
    insertedProfilesCount++;

    // Find all accounts associated with this profile
    const matchingAccounts = rawAccounts.filter((acc: any) => {
      const accProfId =
        typeof acc.profileId === "object"
          ? acc.profileId?.id || acc.profileId?._id
          : acc.profileId;
      return (
        accProfId === zernioProfileId ||
        (!accProfId && rawProfiles.length === 1)
      );
    });

    for (const acc of matchingAccounts) {
      const connZernioId = String(acc.id || acc._id || acc.accountId);
      assignedAccountIds.add(connZernioId);

      let platform = (
        acc.platform ||
        acc.provider ||
        acc.type ||
        "unknown"
      ).toLowerCase();
      if (platform === "x") platform = "twitter";
      if (
        platform === "linkedin" &&
        (acc.metadata?.accountType === "organization" ||
          acc.metadata?.isCompany ||
          acc.type === "company" ||
          isBizAccount)
      ) {
        platform = "linkedin_page";
      }

      if (acc.isActive !== false) {
        discoveredChannels.add(platform);
        if (platform === "linkedin_page") {
          discoveredChannels.add("linkedin");
        }
      }

      const username =
        acc.username ||
        acc.metadata?.profileData?.username ||
        acc.metadata?.userProfile?.username ||
        null;
      const displayName =
        acc.displayName ||
        acc.metadata?.profileData?.displayName ||
        acc.metadata?.userProfile?.displayName ||
        username ||
        `${platform} Channel`;
      const profilePicture =
        acc.profilePicture ||
        acc.metadata?.profileData?.profilePicture ||
        acc.metadata?.userProfile?.profilePicture ||
        null;
      const profileUrl =
        acc.profileUrl ||
        acc.metadata?.profileData?.profileUrl ||
        acc.metadata?.userProfile?.profileUrl ||
        null;
      const followersCount =
        typeof acc.followersCount === "number"
          ? acc.followersCount
          : typeof acc.metadata?.profileData?.followersCount === "number"
          ? acc.metadata?.profileData?.followersCount
          : null;

      await db.insert(schema.zernioConnections).values({
        id: crypto.randomUUID(),
        zernioAccountId: accountId,
        zernioProfileId: profileInternalId,
        connectionId: connZernioId,
        platform,
        username,
        displayName,
        profilePicture,
        profileUrl,
        isActive: acc.isActive !== false ? 1 : 0,
        platformStatus:
          acc.platformStatus || (acc.isActive !== false ? "active" : "inactive"),
        followersCount,
      });
      insertedConnectionsCount++;

      // Check for LinkedIn organization / company pages available to this account
      if (
        (platform === "linkedin" || platform === "linkedin_page") &&
        Array.isArray(acc.metadata?.availableOrganizations) &&
        acc.metadata.availableOrganizations.length > 0
      ) {
        for (const org of acc.metadata.availableOrganizations) {
          const orgUrn = org.urn || (org.id ? `urn:li:organization:${org.id}` : "");
          const compoundConnectionId = orgUrn
            ? `${connZernioId}::${orgUrn}`
            : `${connZernioId}::org-${org.id}`;
          const orgDisplayName = `${org.name || "LinkedIn Page"} (Business Page)`;
          const orgUsername = org.vanityName || (org.id ? String(org.id) : null);
          const orgLogo = org.logoUrl || null;
          const orgUrl = org.vanityName
            ? `https://www.linkedin.com/company/${org.vanityName}`
            : org.id
            ? `https://www.linkedin.com/company/${org.id}`
            : null;

          await db.insert(schema.zernioConnections).values({
            id: crypto.randomUUID(),
            zernioAccountId: accountId,
            zernioProfileId: profileInternalId,
            connectionId: compoundConnectionId,
            platform: "linkedin_page",
            username: orgUsername,
            displayName: orgDisplayName,
            profilePicture: orgLogo,
            profileUrl: orgUrl,
            isActive: acc.isActive !== false ? 1 : 0,
            platformStatus:
              acc.platformStatus || (acc.isActive !== false ? "active" : "inactive"),
            followersCount: null,
          });
          insertedConnectionsCount++;
          if (acc.isActive !== false) {
            discoveredChannels.add("linkedin_page");
          }
        }
      }
    }
  }

  // Handle any orphan accounts that weren't assigned to any profile
  const unassignedAccounts = rawAccounts.filter(
    (acc: any) =>
      !assignedAccountIds.has(String(acc.id || acc._id || acc.accountId))
  );

  if (unassignedAccounts.length > 0) {
    const fallbackProfileInternalId = crypto.randomUUID();
    await db.insert(schema.zernioProfiles).values({
      id: fallbackProfileInternalId,
      zernioAccountId: accountId,
      platform: "profile",
      profileId: "unassigned-profile",
      profileName: "Other Channels",
      isDefault: 0,
      color: null,
    });
    insertedProfilesCount++;

    for (const acc of unassignedAccounts) {
      const connZernioId = String(acc.id || acc._id || acc.accountId);
      let platform = (acc.platform || "unknown").toLowerCase();
      if (platform === "x") platform = "twitter";
      if (
        platform === "linkedin" &&
        (acc.metadata?.accountType === "organization" ||
          acc.metadata?.isCompany ||
          acc.type === "company" ||
          isBizAccount)
      ) {
        platform = "linkedin_page";
      }
      if (acc.isActive !== false) {
        discoveredChannels.add(platform);
        if (platform === "linkedin_page") {
          discoveredChannels.add("linkedin");
        }
      }

      await db.insert(schema.zernioConnections).values({
        id: crypto.randomUUID(),
        zernioAccountId: accountId,
        zernioProfileId: fallbackProfileInternalId,
        connectionId: connZernioId,
        platform,
        username: acc.username || null,
        displayName: acc.displayName || acc.username || `${platform} Channel`,
        profilePicture: acc.profilePicture || null,
        profileUrl: acc.profileUrl || null,
        isActive: acc.isActive !== false ? 1 : 0,
        platformStatus: acc.platformStatus || "active",
        followersCount:
          typeof acc.followersCount === "number" ? acc.followersCount : null,
      });
      insertedConnectionsCount++;

      // Check for LinkedIn organization / company pages
      if (
        (platform === "linkedin" || platform === "linkedin_page") &&
        Array.isArray(acc.metadata?.availableOrganizations) &&
        acc.metadata.availableOrganizations.length > 0
      ) {
        for (const org of acc.metadata.availableOrganizations) {
          const orgUrn = org.urn || (org.id ? `urn:li:organization:${org.id}` : "");
          const compoundConnectionId = orgUrn
            ? `${connZernioId}::${orgUrn}`
            : `${connZernioId}::org-${org.id}`;
          const orgDisplayName = `${org.name || "LinkedIn Page"} (Business Page)`;
          const orgUsername = org.vanityName || (org.id ? String(org.id) : null);
          const orgLogo = org.logoUrl || null;
          const orgUrl = org.vanityName
            ? `https://www.linkedin.com/company/${org.vanityName}`
            : org.id
            ? `https://www.linkedin.com/company/${org.id}`
            : null;

          await db.insert(schema.zernioConnections).values({
            id: crypto.randomUUID(),
            zernioAccountId: accountId,
            zernioProfileId: fallbackProfileInternalId,
            connectionId: compoundConnectionId,
            platform: "linkedin_page",
            username: orgUsername,
            displayName: orgDisplayName,
            profilePicture: orgLogo,
            profileUrl: orgUrl,
            isActive: acc.isActive !== false ? 1 : 0,
            platformStatus:
              acc.platformStatus || (acc.isActive !== false ? "active" : "inactive"),
            followersCount: null,
          });
          insertedConnectionsCount++;
          if (acc.isActive !== false) {
            discoveredChannels.add("linkedin_page");
          }
        }
      }
    }
  }

  checkpointDb();

  return {
    profilesCount: insertedProfilesCount,
    connectionsCount: insertedConnectionsCount,
    availableChannels: Array.from(discoveredChannels),
  };
}

/**
 * Starts a Zernio v2 media upload, PUTs the binary buffer to the presigned URL,
 * and confirms completion via POST /v2/media/uploads/{uploadId}/complete.
 */
export async function uploadMediaToZernio(
  apiKey: string,
  buffer: Buffer,
  filename: string,
  contentType: string
): Promise<{ publicUrl: string; key?: string }> {
  const idempotencyKey = crypto.randomUUID();

  // Step 1: Create media upload session (v2 requires Idempotency-Key)
  const createRes = await fetch(`${ZERNIO_BASE_URL}/media/uploads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({
      filename,
      contentType,
      size: buffer.length,
    }),
  });

  if (!createRes.ok) {
    const errorBody = await createRes.json().catch(() => null);
    throw new Error(
      `Failed to create media upload session on Zernio: ${parseZernioError(
        createRes,
        errorBody,
        "Media upload creation failed"
      )}`
    );
  }

  const createData = await createRes.json();
  const uploadId: string | undefined = createData?.id;
  const uploadUrl: string | undefined = createData?.uploadUrl;
  const initialUrl: string | undefined = createData?.url || createData?.publicUrl;

  if (!uploadId || !uploadUrl) {
    throw new Error("Zernio did not return id and uploadUrl in media upload response.");
  }

  // Step 2: PUT binary buffer to uploadUrl
  const uploadRes = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": contentType,
      "Content-Length": buffer.length.toString(),
    },
    body: new Uint8Array(buffer),
  });

  if (!uploadRes.ok) {
    throw new Error(`Failed to upload media to Zernio storage: ${uploadRes.statusText}`);
  }

  // Step 3: Confirm upload completion (required in Zernio API v2)
  const completeRes = await fetch(
    `${ZERNIO_BASE_URL}/media/uploads/${encodeURIComponent(uploadId)}/complete`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    }
  );

  if (!completeRes.ok) {
    const errorBody = await completeRes.json().catch(() => null);
    throw new Error(
      `Failed to confirm media upload completion on Zernio: ${parseZernioError(
        completeRes,
        errorBody,
        "Media upload completion failed"
      )}`
    );
  }

  const completed = await completeRes.json();
  const publicUrl = completed?.url || initialUrl;

  if (!publicUrl) {
    throw new Error("Zernio did not return a public url after completing media upload.");
  }

  return { publicUrl, key: uploadId };
}

export interface ZernioMediaItem {
  type: "image" | "video" | "document";
  url: string;
  thumbnail?: string;
}

export interface ZernioPublishPayload {
  platform: "linkedin" | "youtube" | "instagram" | "facebook" | "threads" | "twitter" | "x" | "linkedin_page";
  accountId: string; // The social account ID in Zernio
  content: string;
  title?: string | null;
  mediaItems?: ZernioMediaItem[];
  publishNow?: boolean;
  scheduledFor?: string | null;
  queuedFromProfile?: string | null;
  queueId?: string | null;
  platformOptions?: Record<string, any>;
}

/**
 * Publishes or queues a post via Zernio API v2 (POST /v2/posts)
 */
export async function publishPostToZernio(
  apiKey: string,
  payload: ZernioPublishPayload
): Promise<{ id: string; status: string; scheduledFor?: string | null; rawResponse: any }> {
  const idempotencyKey = crypto.randomUUID();
  const mediaItems: ZernioMediaItem[] = payload.mediaItems ? [...payload.mediaItems] : [];

  let targetAccountId = payload.accountId;
  const platformOptions: Record<string, any> = { ...(payload.platformOptions || {}) };

  // Handle compound accountId for LinkedIn Organization: "baseAccountId::urn:li:organization:123"
  if (targetAccountId.includes("::")) {
    const [baseId, orgUrn] = targetAccountId.split("::");
    targetAccountId = baseId;
    if (!platformOptions.organizationUrn) {
      platformOptions.organizationUrn = orgUrn;
    }
  }

  // Normalize platform for Zernio API
  let zernioPlatform = payload.platform as string;
  if (payload.platform === "linkedin_page") {
    zernioPlatform = "linkedin";
  } else if (payload.platform === "x") {
    zernioPlatform = "twitter";
  }

  const platformEntry: any = {
    platform: zernioPlatform,
    accountId: targetAccountId,
  };

  if (zernioPlatform === "youtube") {
    // YouTube requires video title in platformOptions (max 100 chars)
    const rawTitle = payload.title || payload.content.split("\n")[0] || "Video";
    const cleanTitle = rawTitle
      .replace(/^(linkedin\s+(carousel\s+)?(caption|post):\s*)/i, "")
      .trim();
    platformOptions.title = cleanTitle.substring(0, 100);
    if (platformOptions.visibility === undefined) {
      platformOptions.visibility = "public";
    }
    if (platformOptions.madeForKids === undefined) {
      platformOptions.madeForKids = false;
    }
    if (platformOptions.categoryId === undefined) {
      platformOptions.categoryId = "28"; // Science & Technology
    }
    platformEntry.platformOptions = platformOptions;
  } else if (zernioPlatform === "linkedin") {
    if (mediaItems.some((m) => m.type === "document") && !platformOptions.documentTitle) {
      platformOptions.documentTitle = (payload.title || "Document").substring(0, 100);
    }
    if (Object.keys(platformOptions).length > 0) {
      platformEntry.platformOptions = platformOptions;
    }
  } else if (Object.keys(platformOptions).length > 0) {
    platformEntry.platformOptions = platformOptions;
  }

  const body: any = {
    platforms: [platformEntry],
    content: payload.content,
  };

  if (platformOptions.tags && Array.isArray(platformOptions.tags)) {
    body.tags = platformOptions.tags;
  }

  if (payload.queuedFromProfile) {
    body.queuedFromProfile = payload.queuedFromProfile;
    if (payload.queueId) {
      body.queueId = payload.queueId;
    }
    // Omit publishNow and scheduledFor to let Zernio assign the profile's next queue slot
  } else if (payload.scheduledFor) {
    body.scheduledFor = payload.scheduledFor;
    body.publishNow = false;
  } else {
    body.publishNow = payload.publishNow ?? true;
  }

  if (payload.title) {
    body.title = payload.title;
  }

  if (mediaItems.length > 0) {
    body.mediaItems = mediaItems;
  }

  const res = await fetch(`${ZERNIO_BASE_URL}/posts`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(body),
  });

  const responseJson = await res.json().catch(() => null);

  if (!res.ok) {
    throw new Error(
      `Zernio publishing error: ${parseZernioError(res, responseJson, "Failed to create post")}`
    );
  }

  // Note: immediate publish (publishNow: true) returns 202 with Location: /v2/jobs/job_post_{postId}
  if (res.status === 202) {
    const jobLocation = res.headers.get("location");
    console.log(`[Zernio v2] Post accepted asynchronously (202). Location: ${jobLocation || "none"}`);
  }

  const postObj = responseJson?.post || responseJson?.data || responseJson || {};
  const postId = postObj.id || postObj._id || responseJson?.id || responseJson?.postId || idempotencyKey;
  const status =
    postObj.status ||
    responseJson?.status ||
    (res.status === 202 ? "publishing" : payload.queuedFromProfile ? "scheduled" : "published");
  const scheduledFor = postObj.scheduledFor || responseJson?.scheduledFor || null;

  if (Array.isArray(postObj.warnings) && postObj.warnings.length > 0) {
    console.warn("[Zernio v2] Post warnings:", JSON.stringify(postObj.warnings));
  }

  return {
    id: String(postId),
    status,
    scheduledFor,
    rawResponse: responseJson,
  };
}

export function constructPlatformPostUrl(
  platform: string,
  postId: string,
  username?: string | null
): string | null {
  if (!postId) return null;
  const p = (platform || "").toLowerCase();
  if (p === "linkedin" || p === "linkedin_page") {
    const urn = postId.startsWith("urn:li:") ? postId : `urn:li:ugcPost:${postId}`;
    return `https://www.linkedin.com/feed/update/${urn}/`;
  }
  if (p === "threads") {
    return username
      ? `https://www.threads.net/@${username}/post/${postId}`
      : `https://www.threads.net/post/${postId}`;
  }
  if (p === "youtube") {
    return `https://www.youtube.com/watch?v=${postId}`;
  }
  if (p === "twitter" || p === "x") {
    return username
      ? `https://x.com/${username}/status/${postId}`
      : `https://x.com/i/web/status/${postId}`;
  }
  if (p === "facebook") {
    return `https://www.facebook.com/${postId}`;
  }
  if (p === "instagram") {
    return `https://www.instagram.com/p/${postId}/`;
  }
  return null;
}

export interface QueuedPostPlatform {
  platform: string;
  status: string;
  username?: string | null;
  displayName?: string | null;
  profilePicture?: string | null;
  scheduledFor?: string | null;
  platformOptions?: Record<string, any>;
  platformPostUrl?: string | null;
  platformPostId?: string | null;
  publishedAt?: string | null;
}

export interface QueuedPostItem {
  id: string;
  zernioAccountId: string;
  zernioAccountName: string;
  profileId?: string | null;
  profileName?: string | null;
  title: string;
  content: string;
  scheduledFor: string | null;
  status: string;
  queueId?: string | null;
  mediaItems: Array<{
    url: string;
    type: "video" | "image" | "document" | string;
  }>;
  platforms: QueuedPostPlatform[];
  publishedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface AccountQueueSummary {
  accountId: string;
  accountName: string;
  totalQueued: number;
  platforms: string[];
  profiles: Array<{
    id: string;
    name: string;
    queuedCount: number;
  }>;
}

export interface ZernioQueuesResponse {
  accounts: AccountQueueSummary[];
  posts: QueuedPostItem[];
  totalQueued: number;
  nextScheduledAt: string | null;
}

/**
 * Fetches all queued / scheduled posts across all configured Zernio accounts
 */
export async function getZernioQueues(options?: {
  accountId?: string;
  status?: string;
}): Promise<ZernioQueuesResponse> {
  const accounts = await db.select().from(schema.zernioAccounts);
  const profiles = await db.select().from(schema.zernioProfiles);
  const connections = await db.select().from(schema.zernioConnections);

  const statusFilter = options?.status || "scheduled";
  const targetAccounts = options?.accountId
    ? accounts.filter((a) => a.id === options.accountId)
    : accounts;

  const allPosts: QueuedPostItem[] = [];
  const accountSummaries: AccountQueueSummary[] = [];

  for (const acc of targetAccounts) {
    let apiKey = "";
    try {
      apiKey = decrypt(acc.apiKey);
    } catch {
      continue;
    }

    try {
      const url =
        statusFilter === "all"
          ? `${ZERNIO_BASE_URL}/posts?limit=100&include=platformOptions`
          : `${ZERNIO_BASE_URL}/posts?status=${encodeURIComponent(
              statusFilter
            )}&limit=100&include=platformOptions`;

      const rawPosts = await fetchZernioAllPages(url, apiKey, { cache: "no-store" });
      const accountProfiles = profiles.filter((p) => p.zernioAccountId === acc.id);
      const accountConnections = connections.filter((c) => c.zernioAccountId === acc.id);

      const platformsSet = new Set<string>();

      for (const p of rawPosts) {
        const matchingProfile = accountProfiles.find(
          (prof) => prof.profileId === p.queuedFromProfile || prof.id === p.queuedFromProfile
        );

        const platforms: QueuedPostPlatform[] = (p.platforms || []).map((pl: any) => {
          const platName = pl.platform || "unknown";
          platformsSet.add(platName);

          let postUrl = pl.platformPostUrl || p.platformPostUrl || null;
          const postId = pl.platformPostId || p.platformPostId || null;

          // In v2, pl.accountId is a string ID; enrich display metadata from local connections
          const plAccountId =
            typeof pl.accountId === "string"
              ? pl.accountId
              : pl.accountId?.id || pl.accountId?._id || null;
          const matchedConn = plAccountId
            ? accountConnections.find(
                (c) => c.connectionId === plAccountId || c.connectionId.startsWith(`${plAccountId}::`)
              )
            : undefined;

          const username =
            pl.username ||
            (typeof pl.accountId === "object" ? pl.accountId?.username : null) ||
            matchedConn?.username ||
            null;
          const displayName =
            (typeof pl.accountId === "object" ? pl.accountId?.displayName : null) ||
            matchedConn?.displayName ||
            null;
          const profilePicture =
            (typeof pl.accountId === "object" ? pl.accountId?.profilePicture : null) ||
            matchedConn?.profilePicture ||
            null;

          if (!postUrl && postId) {
            postUrl = constructPlatformPostUrl(platName, String(postId), username);
          }

          return {
            platform: platName,
            status: pl.status || p.status || "pending",
            username,
            displayName,
            profilePicture,
            scheduledFor: pl.scheduledFor || p.scheduledFor || null,
            platformOptions: pl.platformOptions || {},
            platformPostUrl: postUrl,
            platformPostId: postId ? String(postId) : null,
            publishedAt: pl.publishedAt || p.publishedAt || null,
          };
        });

        allPosts.push({
          id: String(p.id || p._id),
          zernioAccountId: acc.id,
          zernioAccountName: acc.name,
          profileId: p.queuedFromProfile || null,
          profileName: matchingProfile?.profileName || null,
          title: p.title || "",
          content: p.content || "",
          scheduledFor: p.scheduledFor || null,
          status: p.status || statusFilter,
          queueId: p.queueId || null,
          mediaItems: (p.mediaItems || []).map((m: any) => ({
            url: m.url,
            type: m.type || "image",
          })),
          platforms,
          publishedAt: p.publishedAt || null,
          createdAt: p.createdAt || null,
          updatedAt: p.updatedAt || null,
        });
      }

      accountSummaries.push({
        accountId: acc.id,
        accountName: acc.name,
        totalQueued: rawPosts.length,
        platforms: Array.from(platformsSet),
        profiles: accountProfiles.map((prof) => ({
          id: prof.id,
          name: prof.profileName || prof.platform,
          queuedCount: rawPosts.filter((p: any) => p.queuedFromProfile === prof.profileId).length,
        })),
      });
    } catch (err: any) {
      console.error(`[Zernio Queues] Error querying account ${acc.name}:`, err);
      accountSummaries.push({
        accountId: acc.id,
        accountName: acc.name,
        totalQueued: 0,
        platforms: [],
        profiles: [],
      });
    }
  }

  // Sort chronologically ascending by scheduledFor (soonest scheduled first)
  allPosts.sort((a, b) => {
    if (!a.scheduledFor) return 1;
    if (!b.scheduledFor) return -1;
    return new Date(a.scheduledFor).getTime() - new Date(b.scheduledFor).getTime();
  });

  const nextScheduledAt =
    allPosts.find((p) => p.scheduledFor && new Date(p.scheduledFor).getTime() > Date.now())
      ?.scheduledFor ||
    allPosts[0]?.scheduledFor ||
    null;

  return {
    accounts: accountSummaries,
    posts: allPosts,
    totalQueued: allPosts.length,
    nextScheduledAt,
  };
}

/**
 * Deletes / cancels a queued post from Zernio
 */
export async function deleteZernioQueuedPost(
  postId: string,
  accountId: string
): Promise<boolean> {
  const accounts = await db
    .select()
    .from(schema.zernioAccounts)
    .where(eq(schema.zernioAccounts.id, accountId));

  if (accounts.length === 0) throw new Error("Zernio account not found");
  const apiKey = decrypt(accounts[0].apiKey);

  const res = await fetch(`${ZERNIO_BASE_URL}/posts/${postId}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  });

  if (!res.ok) {
    const errorJson = await res.json().catch(() => null);
    throw new Error(
      parseZernioError(
        res,
        errorJson,
        `Failed to delete queued post from Zernio: ${res.statusText}`
      )
    );
  }

  return true;
}

/**
 * Fetches a single post by ID from Zernio to inspect its live status and post URL
 */
export async function getZernioPost(
  postId: string,
  accountId?: string | null
): Promise<{
  id: string;
  status: string;
  scheduledFor?: string | null;
  publishedAt?: string | null;
  platformPostUrl?: string | null;
  platformPostId?: string | null;
  rawResponse?: any;
} | null> {
  const accounts = await db.select().from(schema.zernioAccounts);
  if (accounts.length === 0) return null;

  // Prioritize matching account ID if provided
  const targetAccounts = accountId
    ? [
        ...accounts.filter((a) => a.id === accountId),
        ...accounts.filter((a) => a.id !== accountId),
      ]
    : accounts;

  for (const acc of targetAccounts) {
    let apiKey = "";
    try {
      apiKey = decrypt(acc.apiKey);
    } catch {
      continue;
    }

    try {
      const res = await fetch(`${ZERNIO_BASE_URL}/posts/${postId}`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        cache: "no-store",
        signal: AbortSignal.timeout(4000),
      });

      if (!res.ok) continue;

      const data = await res.json();
      const p = data.post || data;
      const pl = p.platforms?.[0];

      let postUrl = pl?.platformPostUrl || p.platformPostUrl || null;
      const platformPostId = pl?.platformPostId || p.platformPostId || null;
      const platName = pl?.platform || p.platform || "";
      const username =
        pl?.username ||
        (typeof pl?.accountId === "object" ? pl?.accountId?.username : null) ||
        null;

      if (!postUrl && platformPostId) {
        postUrl = constructPlatformPostUrl(platName, String(platformPostId), username);
      }

      return {
        id: String(p.id || p._id || postId),
        status: p.status || pl?.status || "unknown",
        scheduledFor: p.scheduledFor || pl?.scheduledFor || null,
        publishedAt: p.publishedAt || pl?.publishedAt || null,
        platformPostUrl: postUrl,
        platformPostId: platformPostId ? String(platformPostId) : null,
        rawResponse: p,
      };
    } catch {
      continue;
    }
  }

  return null;
}

export interface ZernioSyncResult {
  totalZernioPosts: number;
  matchedPosts: number;
  updatedStatuses: number;
  scheduledCount: number;
  publishedCount: number;
  failedCount: number;
  contentItemUpdated?: number;
}

/**
 * Fetches all live posts from Zernio across all accounts, matches them with
 * local channel posts, and updates their exact status (scheduled vs published vs failed),
 * queue timestamps, and platform URLs.
 */
export async function syncZernioStatuses(options?: {
  contentItemId?: string;
  postId?: string;
}): Promise<ZernioSyncResult> {
  const accounts = await db.select().from(schema.zernioAccounts);
  if (accounts.length === 0) {
    return {
      totalZernioPosts: 0,
      matchedPosts: 0,
      updatedStatuses: 0,
      scheduledCount: 0,
      publishedCount: 0,
      failedCount: 0,
      contentItemUpdated: 0,
    };
  }

  // 1. Fetch all posts across all accounts with pagination support
  const allZernioPosts: Array<{
    id: string;
    zernioAccountId: string;
    zernioAccountName: string;
    title?: string | null;
    content?: string | null;
    scheduledFor?: string | null;
    publishedAt?: string | null;
    status: string;
    platforms: Array<{
      platform: string;
      status?: string;
      scheduledFor?: string | null;
      publishedAt?: string | null;
      platformPostUrl?: string | null;
      platformPostId?: string | null;
      username?: string | null;
      errorMessage?: string | null;
    }>;
  }> = [];

  for (const acc of accounts) {
    let apiKey = "";
    try {
      apiKey = decrypt(acc.apiKey);
    } catch {
      continue;
    }

    try {
      const rawPosts = await fetchZernioAllPages(
        `${ZERNIO_BASE_URL}/posts?limit=100`,
        apiKey,
        { cache: "no-store" }
      );

      for (const p of rawPosts) {
        allZernioPosts.push({
          id: String(p.id || p._id),
          zernioAccountId: acc.id,
          zernioAccountName: acc.name,
          title: p.title || null,
          content: p.content || null,
          scheduledFor: p.scheduledFor || null,
          publishedAt: p.publishedAt || null,
          status: p.status || "scheduled",
          platforms: (p.platforms || []).map((pl: any) => {
            const platName = pl.platform || "unknown";
            let postUrl = pl.platformPostUrl || p.platformPostUrl || null;
            const postId = pl.platformPostId || p.platformPostId || null;
            const username =
              pl.username ||
              (typeof pl.accountId === "object" ? pl.accountId?.username : null) ||
              null;
            if (!postUrl && postId) {
              postUrl = constructPlatformPostUrl(platName, String(postId), username);
            }
            const errorMessage =
              pl.error?.message ||
              pl.errorMessage ||
              p.error?.message ||
              p.errorMessage ||
              null;
            return {
              platform: platName,
              status: pl.status || p.status,
              scheduledFor: pl.scheduledFor || p.scheduledFor || null,
              publishedAt: pl.publishedAt || p.publishedAt || null,
              platformPostUrl: postUrl,
              platformPostId: postId ? String(postId) : null,
              username,
              errorMessage,
            };
          }),
        });
      }
    } catch (fetchErr) {
      console.warn(
        `[syncZernioStatuses] Failed to fetch posts for account ${acc.name}:`,
        fetchErr
      );
    }
  }

  // 2. Fetch all local non-skool channel posts from DB
  const localPosts = await db
    .select()
    .from(schema.channelPosts)
    .where(ne(schema.channelPosts.channel, "skool"));

  let matchedPosts = 0;
  let updatedStatuses = 0;
  let scheduledCount = 0;
  let publishedCount = 0;
  let failedCount = 0;
  let contentItemUpdated = 0;
  const nowIso = new Date().toISOString();

  // If targeted to a specific content item or post, check live status directly for immediate accuracy
  if (options?.contentItemId || options?.postId) {
    const targetPosts = localPosts.filter((p) => {
      if (options.postId && p.id === options.postId) return true;
      if (options.contentItemId && p.contentItemId === options.contentItemId) return true;
      return false;
    });

    for (const p of targetPosts) {
      if (p.zernioPostId) {
        try {
          const live = await getZernioPost(p.zernioPostId, p.zernioAccountId);
          if (live) {
            let finalStatus: "scheduled" | "published" | "failed" | "draft" = "draft";
            if (live.status === "scheduled") finalStatus = "scheduled";
            else if (live.status === "published") finalStatus = "published";
            else if (live.status === "failed") finalStatus = "failed";

            const postUrl = live.platformPostUrl || p.platformPostUrl || null;
            const scheduledFor = live.scheduledFor || p.scheduledFor || null;
            const publishedAt = finalStatus === "published" ? (live.publishedAt || nowIso) : null;

            if (
              p.status !== finalStatus ||
              (postUrl && p.platformPostUrl !== postUrl) ||
              (scheduledFor && p.scheduledFor !== scheduledFor)
            ) {
              await db
                .update(schema.channelPosts)
                .set({
                  status: finalStatus,
                  scheduledFor,
                  publishedAt,
                  platformPostUrl: postUrl,
                  platformPostId: live.platformPostId || p.platformPostId,
                  updatedAt: nowIso,
                })
                .where(eq(schema.channelPosts.id, p.id));

              p.status = finalStatus;
              p.platformPostUrl = postUrl;
              p.scheduledFor = scheduledFor;
              updatedStatuses++;
              contentItemUpdated++;
            }
          }
        } catch (e) {
          console.warn("[syncZernioStatuses] Direct post check error:", e);
        }
      }
    }
  }

  // Track matched local post IDs to ensure 1-to-1 matching
  const matchedLocalIds = new Set<string>();

  for (const zp of allZernioPosts) {
    const pl = zp.platforms?.[0];
    let targetChannel = pl?.platform?.toLowerCase();

    // Route LinkedIn Business Page vs Personal based on account name
    if (
      (zp.zernioAccountName?.toLowerCase().includes("biz") ||
        zp.zernioAccountName?.toLowerCase().includes("page")) &&
      targetChannel === "linkedin"
    ) {
      targetChannel = "linkedin_page";
    }
    if (targetChannel === "twitter" || targetChannel === "x") {
      targetChannel = "threads";
    }

    // Matching Step 1: Match by zernioPostId
    let match = localPosts.find((p) => p.zernioPostId === zp.id);

    // Matching Step 2: Match by normalized title & target channel
    if (!match && zp.title && targetChannel) {
      const normZpTitle = zp.title.trim().toLowerCase();
      match = localPosts.find((p) => {
        if (p.channel !== targetChannel || !p.title || matchedLocalIds.has(p.id)) return false;
        const normLocalTitle = p.title.trim().toLowerCase();
        return (
          normLocalTitle === normZpTitle ||
          normLocalTitle.startsWith(normZpTitle) ||
          normZpTitle.startsWith(normLocalTitle)
        );
      });
    }

    // Matching Step 3: Match by body content snippet & target channel
    if (!match && zp.content && targetChannel) {
      const snippet = zp.content.trim().slice(0, 80).toLowerCase().replace(/\s+/g, " ");
      match = localPosts.find((p) => {
        if (p.channel !== targetChannel || !p.body || matchedLocalIds.has(p.id)) return false;
        const localSnippet = p.body.trim().slice(0, 150).toLowerCase().replace(/\s+/g, " ");
        return localSnippet.includes(snippet.slice(0, 50));
      });
    }

    if (!match) continue;

    matchedPosts++;
    matchedLocalIds.add(match.id);

    // Determine status from Zernio post & platform
    const zernioStatus = pl?.status || zp.status;
    let finalStatus: "scheduled" | "published" | "failed" | "draft" = "draft";
    if (zernioStatus === "scheduled" || zp.status === "scheduled") {
      finalStatus = "scheduled";
      scheduledCount++;
    } else if (zernioStatus === "published" || zp.status === "published") {
      finalStatus = "published";
      publishedCount++;
    } else if (zernioStatus === "failed" || zp.status === "failed") {
      finalStatus = "failed";
      failedCount++;
    } else if (zernioStatus === "draft" || zp.status === "draft") {
      finalStatus = "draft";
    }

    // Resolve post URL from platform response
    let postUrl = pl?.platformPostUrl || match.platformPostUrl || null;
    const platformPostId = pl?.platformPostId || match.platformPostId || null;
    if (!postUrl && platformPostId && targetChannel) {
      postUrl = constructPlatformPostUrl(targetChannel, String(platformPostId), pl?.username);
    }

    const scheduledFor = zp.scheduledFor || pl?.scheduledFor || match.scheduledFor || null;
    const publishedAt =
      finalStatus === "published"
        ? pl?.publishedAt || zp.publishedAt || match.publishedAt || nowIso
        : null;

    const needsUpdate =
      match.status !== finalStatus ||
      match.zernioPostId !== zp.id ||
      (finalStatus === "published" && postUrl && match.platformPostUrl !== postUrl) ||
      (finalStatus === "scheduled" && scheduledFor && match.scheduledFor !== scheduledFor);

    if (needsUpdate) {
      await db
        .update(schema.channelPosts)
        .set({
          status: finalStatus,
          zernioPostId: zp.id,
          zernioAccountId: zp.zernioAccountId || match.zernioAccountId,
          scheduledFor,
          publishedAt,
          platformPostUrl: postUrl,
          platformPostId: platformPostId ? String(platformPostId) : null,
          errorMessage: finalStatus === "failed" ? (pl?.errorMessage || "Failed in Zernio") : null,
          updatedAt: nowIso,
        })
        .where(eq(schema.channelPosts.id, match.id));

      updatedStatuses++;
      if (options?.contentItemId && match.contentItemId === options.contentItemId) {
        contentItemUpdated++;
      }
    }
  }

  // 3. For any local post marked as 'scheduled' that has a zernioPostId
  // but was NOT in the active Zernio posts list, check if it was deleted or published
  const remainingScheduled = localPosts.filter(
    (p) => p.status === "scheduled" && p.zernioPostId && !matchedLocalIds.has(p.id)
  );

  for (const p of remainingScheduled) {
    try {
      const livePost = await getZernioPost(p.zernioPostId!, p.zernioAccountId);
      if (!livePost) {
        // Post no longer exists in Zernio -> reset to draft
        await db
          .update(schema.channelPosts)
          .set({
            status: "draft",
            scheduledFor: null,
            publishedAt: null,
            updatedAt: nowIso,
          })
          .where(eq(schema.channelPosts.id, p.id));
        updatedStatuses++;
        if (options?.contentItemId && p.contentItemId === options.contentItemId) {
          contentItemUpdated++;
        }
      } else if (livePost.status !== p.status) {
        let finalStatus = "draft";
        if (livePost.status === "scheduled") finalStatus = "scheduled";
        else if (livePost.status === "published") finalStatus = "published";
        else if (livePost.status === "failed") finalStatus = "failed";

        await db
          .update(schema.channelPosts)
          .set({
            status: finalStatus,
            scheduledFor: livePost.scheduledFor || null,
            publishedAt: finalStatus === "published" ? (livePost.publishedAt || nowIso) : null,
            platformPostUrl: livePost.platformPostUrl || p.platformPostUrl,
            platformPostId: livePost.platformPostId || p.platformPostId,
            updatedAt: nowIso,
          })
          .where(eq(schema.channelPosts.id, p.id));
        updatedStatuses++;
        if (options?.contentItemId && p.contentItemId === options.contentItemId) {
          contentItemUpdated++;
        }
      }
    } catch {
      // Ignore individual lookup errors
    }
  }

  checkpointDb();

  return {
    totalZernioPosts: allZernioPosts.length,
    matchedPosts,
    updatedStatuses,
    scheduledCount,
    publishedCount,
    failedCount,
    contentItemUpdated,
  };
}
