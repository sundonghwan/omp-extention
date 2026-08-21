import type { WorkspaceSession } from "./types";

const MIN_FUZZY_SCORE = 300;

interface RankedSession {
  readonly session: WorkspaceSession;
  readonly score: number;
  readonly hasLiteralMatch: boolean;
  readonly normalizedTitle: string;
}

function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\\/]/g, "/");
}

function tokenScore(field: string, token: string): number | undefined {
  const startIndex = field.indexOf(token);
  if (startIndex !== -1) {
    return (
      1000 -
      Math.min(startIndex, 200) -
      Math.min(field.length - token.length, 200)
    );
  }

  let previousPosition = -1;
  let firstPosition = -1;
  let gaps = 0;
  for (let tokenIndex = 0; tokenIndex < token.length; tokenIndex += 1) {
    const position = field.indexOf(token[tokenIndex]!, previousPosition + 1);
    if (position === -1) {
      return undefined;
    }
    if (firstPosition === -1) {
      firstPosition = position;
    } else {
      gaps += position - previousPosition - 1;
    }
    previousPosition = position;
  }

  const score =
    500 -
    4 * gaps -
    2 * firstPosition -
    Math.min(field.length - token.length, 200);
  return score >= MIN_FUZZY_SCORE ? score : undefined;
}

function compareUtf16(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export function rankWorkspaceSessions(
  sessions: readonly WorkspaceSession[],
  query: string,
): WorkspaceSession[] {
  const normalizedQuery = normalizeSearchText(query).trim();
  const tokens = normalizedQuery.length === 0 ? [] : normalizedQuery.split(/\s+/);
  const ranked: RankedSession[] = [];

  for (const session of sessions) {
    const normalizedTitle = normalizeSearchText(session.title);
    const fields = [
      normalizedTitle,
      normalizeSearchText(session.cwd),
      normalizeSearchText(session.catalogSource),
      normalizeSearchText(session.ownerAgent),
    ];
    let score = normalizedTitle === normalizedQuery ? 100 : 0;
    let hasLiteralMatch = false;
    let matchesAllTokens = true;

    for (const token of tokens) {
      let bestScore: number | undefined;
      for (const field of fields) {
        const fieldScore = tokenScore(field, token);
        if (fieldScore !== undefined && (bestScore === undefined || fieldScore > bestScore)) {
          bestScore = fieldScore;
        }
      }
      if (bestScore === undefined) {
        matchesAllTokens = false;
        break;
      }
      score += bestScore;
      hasLiteralMatch ||= bestScore >= 600;
    }

    if (matchesAllTokens) {
      ranked.push({ session, score, hasLiteralMatch, normalizedTitle });
    }
  }

  ranked.sort((left, right) => {
    if (left.hasLiteralMatch !== right.hasLiteralMatch) {
      return left.hasLiteralMatch ? -1 : 1;
    }
    if (left.score !== right.score) {
      return left.score > right.score ? -1 : 1;
    }

    const leftUpdatedAt = left.session.updatedAt;
    const rightUpdatedAt = right.session.updatedAt;
    if (leftUpdatedAt === undefined && rightUpdatedAt !== undefined) {
      return 1;
    }
    if (leftUpdatedAt !== undefined && rightUpdatedAt === undefined) {
      return -1;
    }
    if (
      leftUpdatedAt !== undefined &&
      rightUpdatedAt !== undefined &&
      leftUpdatedAt !== rightUpdatedAt
    ) {
      return leftUpdatedAt > rightUpdatedAt ? -1 : 1;
    }

    const titleOrder = compareUtf16(left.normalizedTitle, right.normalizedTitle);
    if (titleOrder !== 0) {
      return titleOrder;
    }
    return compareUtf16(left.session.key, right.session.key);
  });

  return ranked.map(({ session }) => session);
}
