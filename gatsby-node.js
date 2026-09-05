const { createRemoteFileNode } = require("gatsby-source-filesystem");
const fetch = require("node-fetch");
const probe = require("probe-image-size");
const { createReadStream } = require("fs");

// Both JSON documents below are third-party data fetched at build time, so a bad
// response has to fail loudly here. `response.json()` on an HTML error page
// throws `SyntaxError: Unexpected token '<' ...`, which names neither the URL nor
// the status code, and the whole build stops on it.
async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch ${url}: ${response.status} ${response.statusText}`
    );
  }
  return response.json();
}

// How many icons may be downloaded at the same time. See the comment above the
// mapWithConcurrency() call for why this limit exists.
const ICON_FETCH_CONCURRENCY = 8;

// Runs `mapper` over `items` with at most `limit` calls in flight, and returns
// the results in input order regardless of the order they completed in.
//
// `index` is read and incremented with no await in between, so two workers can
// never be handed the same item.
async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let next = 0;

  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index], index);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );

  return results;
}

exports.sourceNodes = async ({
  actions,
  createNodeId,
  createContentDigest,
  store,
  cache,
  reporter,
}) => {
  const { createNode } = actions;

  const chains = await fetchJson("https://chainid.network/chains.json");

  const icons = await fetchJson("https://chainid.network/chain_icons.json");

  async function fetchIcon(name, file) {
    const cid = file.url.slice(7);

    const wrappedCreateNode = async (node, args) => {
      const stream = createReadStream(node.absolutePath);
      try {
        // Validate image type to prevent issues with invalid images
        const imageSize = await probe(stream);
        if (imageSize.type !== node.ext.slice(1)) {
          throw new Error("Invalid image");
        }
        return await createNode(node, args);
      } finally {
        // probe() stops reading as soon as it has parsed the header, and the
        // `Invalid image` throw above left the handle open for good. One leaked
        // descriptor per icon went unnoticed while this ran a single download at
        // a time; it is an EMFILE risk now that several run at once. destroy()
        // on an already-closed stream is a no-op.
        stream.destroy();
      }
    };

    // Try iconsDownload first as it is way faster.
    try {
      return await createRemoteFileNode({
        url: `https://chainid.network/iconsDownload/${cid}`,
        createNode: wrappedCreateNode,
        createNodeId,
        store,
        cache,
        reporter,
        name,
        ext: `.${file.format}`,
      });
    } catch (error) {
      // Expected often enough that it is not a warning, but swallowing it
      // without a trace made a broken iconsDownload look identical to an icon
      // that simply is not published.
      reporter.verbose(
        `iconsDownload failed for "${name}" (${cid}), falling back to IPFS: ${error}`
      );
    }

    // Fallback to IPFS
    try {
      return await createRemoteFileNode({
        url: `https://ipfs.io/ipfs/${cid}`,
        createNode: wrappedCreateNode,
        createNodeId,
        store,
        cache,
        reporter,
        name,
        ext: `.${file.format}`,
      });
    } catch (error) {
      // Terminal failure for this icon: the chain node is still created, just
      // without an icon, so this must not throw -- but it must be visible.
      reporter.warn(
        `Could not fetch icon "${name}" (${cid}) from iconsDownload or ipfs.io: ${error}`
      );
    }

    return null;
  }

  // This used to be:
  //
  //   icons.reduce(async (previousPromise, icon) => {
  //     const result = await fetchIcon(iconName, iconFile);  // started first
  //     const acc = await previousPromise;                   // awaited second
  //     ...
  //   }, Promise.resolve({}))
  //
  // reduce() is synchronous: it calls the async callback once per entry without
  // waiting for the previous one. Because the callback awaited fetchIcon before
  // previousPromise, every entry's download started in the same synchronous pass
  // -- 1291 concurrent icon fetches for the chain_icons.json served today, each
  // able to issue a second request to ipfs.io when the first one fails, plus a
  // createReadStream per success. That is enough to hit remote rate limits and
  // the process descriptor limit, and the catch blocks in fetchIcon swallowed
  // every resulting error, so the only symptom was silently missing icons.
  // (GATSBY_INCOMPLETE_RETRY_LIMIT=1 in the build script hints at the fallout.)
  //
  // Awaiting previousPromise first would serialise all 1291 downloads; a small
  // fixed pool keeps the build fast while staying inside those limits.
  const iconResults = await mapWithConcurrency(
    icons,
    ICON_FETCH_CONCURRENCY,
    async (icon) => {
      const iconName = icon.name;
      const iconFile = icon.icons?.[0];

      // All 1291 entries currently published have icons[0].url, but sourceNodes
      // has no error boundary: one entry without it would abort the entire build
      // in fetchIcon with a bare "Cannot read properties of undefined (reading
      // 'url')" that names neither the file nor the chain.
      if (typeof iconFile?.url !== "string") {
        reporter.warn(
          `Skipping icon "${iconName}": chain_icons.json entry has no icons[0].url`
        );
        return null;
      }

      return { iconName, result: await fetchIcon(iconName, iconFile) };
    }
  );

  // Folded in input order, so a duplicate name resolves to the last entry in the
  // array exactly as the sequential reduce chain resolved it.
  const iconFiles = {};
  for (const entry of iconResults) {
    if (entry?.result) {
      iconFiles[entry.iconName] = entry.result;
    }
  }

  chains
    // Filter out non HTTP(S) RPC URLs
    .map((chain) => ({
      ...chain,
      rpc: chain.rpc.filter(
        (rpc) => rpc.startsWith("http://") || rpc.startsWith("https://")
      ),
    }))
    .filter((chain) => chain.rpc.length > 0)
    .forEach((chain) => {
      const icon = chain.icon;
      const iconFileId = iconFiles[icon]?.id;
      const chainData = { ...chain, icon: iconFileId };
      const node = {
        ...chainData,
        parent: null,
        children: [],
        id: createNodeId(`chain__${chainData.chainId}`),
        internal: {
          type: "Chain",
          content: JSON.stringify(chainData),
          contentDigest: createContentDigest(chainData),
        },
      };
      createNode(node);
    });
};

exports.createSchemaCustomization = ({ actions }) => {
  const { createTypes } = actions;
  const typeDefs = `
    type Chain implements Node {
      icon: File @link(from: "icon")
    }
  `;
  createTypes(typeDefs);
};
