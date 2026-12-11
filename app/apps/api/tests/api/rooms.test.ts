import { MAX_BATCH_CODES, SORT_KEYS } from "@thm/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertDatabaseReady, buildTestApp, closeDatabase, EXPECTED_ROOMS } from "./harness.js";

let app: FastifyInstance;

type RoomSummary = {
  code: string;
  title: string;
  durationMinutes: number | null;
  publishedAt: string | null;
  difficulty: { key: string; level: number };
  type: { key: string };
  teams: Array<{ key: string }>;
  tags: { technology: Array<{ slug: string }>; tool: Array<{ slug: string }> };
};

type RoomList = {
  data: RoomSummary[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
  search: { term: string; strategy: string } | null;
};

async function list(url: string): Promise<RoomList> {
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode).toBe(200);
  return response.json<RoomList>();
}

beforeAll(async () => {
  await assertDatabaseReady();
  app = await buildTestApp();
});

afterAll(async () => {
  await app.close();
  await closeDatabase();
});

describe("/api/rooms — liste et pagination", () => {
  it("sans filtre, rend les 714 rooms actives paginees", async () => {
    const body = await list("/api/rooms");
    expect(body.pagination.total).toBe(EXPECTED_ROOMS);
    expect(body.pagination.limit).toBe(24);
    expect(body.pagination.totalPages).toBe(Math.ceil(EXPECTED_ROOMS / 24));
    expect(body.data).toHaveLength(24);
    expect(body.search).toBeNull();
  });

  it("trie par popularité par défaut, et par republication seulement sur demande", async () => {
    const [defaultList, popularList, recentList] = await Promise.all([
      list("/api/rooms?limit=100"),
      list("/api/rooms?limit=100&sort=popular"),
      list("/api/rooms?limit=100&sort=recent"),
    ]);
    const codes = (body: RoomList) => body.data.map((room) => room.code);
    expect(codes(defaultList)).toEqual(codes(popularList));
    expect(codes(defaultList)).not.toEqual(codes(recentList));

    const dates = recentList.data.map((room) => room.publishedAt ?? "");
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("n'expose ni `id`, ni `raw`, ni `search_vector`", async () => {
    // Regles 1 et 2 de D5, verifiees sur la reponse reelle et non sur l'intention.
    const response = await app.inject({ method: "GET", url: "/api/rooms?limit=100" });
    expect(response.body).not.toMatch(/"raw"/);
    expect(response.body).not.toMatch(/"searchVector"|"search_vector"/);
    for (const room of response.json<RoomList>().data) {
      expect(room).not.toHaveProperty("id");
    }
  });
});

/**
 * LE TEST QUI ATTRAPE LE BUG DE PAGINATION.
 *
 * Un `ORDER BY` sans departage laisse PostgreSQL libre de rendre les ex aequo dans
 * n'importe quel ordre, et cet ordre peut differer d'une requete a l'autre. Avec
 * `LIMIT/OFFSET`, des rooms apparaissent alors deux fois sur deux pages
 * consecutives et d'autres jamais. Cela ne se voit pas sur une page.
 *
 * MESURE sur ce dataset, tri par duree, sept pages de 50 :
 *   sans `, code ASC` : 350 lignes rendues, 276 codes distincts (74 doublons)
 *   avec `, code ASC` : 350 lignes rendues, 350 codes distincts
 *
 * Le defaut n'a donc rien de theorique : c'est le cas majoritaire, parce que 710
 * des 714 rooms sont ex aequo sur la duree.
 */
describe("stabilite de la pagination sur tous les tris", () => {
  it.each(SORT_KEYS)(
    "sort=%s : parcourir toutes les pages rend 714 codes distincts",
    async (sort) => {
      const limit = 100;
      const collected: string[] = [];

      const first = await list(`/api/rooms?sort=${sort}&limit=${limit}&page=1`);
      expect(first.pagination.total).toBe(EXPECTED_ROOMS);
      collected.push(...first.data.map((room) => room.code));

      for (let page = 2; page <= first.pagination.totalPages; page += 1) {
        const body = await list(`/api/rooms?sort=${sort}&limit=${limit}&page=${page}`);
        collected.push(...body.data.map((room) => room.code));
      }

      expect(collected).toHaveLength(EXPECTED_ROOMS);
      expect(new Set(collected).size).toBe(EXPECTED_ROOMS);
    },
    30_000,
  );

  it("la meme page redemandee rend exactement la meme sequence", async () => {
    const url = "/api/rooms?sort=shortest&limit=50&page=4";
    const [first, second, third] = await Promise.all([list(url), list(url), list(url)]);
    const codes = (body: RoomList) => body.data.map((room) => room.code);
    expect(codes(second)).toEqual(codes(first));
    expect(codes(third)).toEqual(codes(first));
  });

  it("les tris ordonnent bien sur leur cle", async () => {
    const shortest = await list("/api/rooms?sort=shortest&limit=100");
    const durations = shortest.data.map((room) => room.durationMinutes ?? Number.MAX_SAFE_INTEGER);
    expect(durations).toEqual([...durations].sort((a, b) => a - b));

    const byDifficulty = await list("/api/rooms?sort=difficulty&limit=100");
    const levels = byDifficulty.data.map((room) => room.difficulty.level);
    expect(levels).toEqual([...levels].sort((a, b) => a - b));

    // Le comparateur reproduit exactement `ORDER BY lower(title)` : repli en
    // minuscules puis ordre des points de code. Surtout PAS `localeCompare`, qui
    // reintroduirait une collation et ferait passer le test pour de mauvaises
    // raisons — ou echouer pour de mauvaises raisons.
    const alphabetical = await list("/api/rooms?sort=az&limit=100");
    const titles = alphabetical.data.map((room) => room.title);
    const byLowerCase = [...titles].sort((a, b) => {
      const left = a.toLowerCase();
      const right = b.toLowerCase();
      if (left === right) return 0;
      return left < right ? -1 : 1;
    });
    expect(titles).toEqual(byLowerCase);
  });
});

describe("filtres : OU dans une facette, ET entre facettes", () => {
  it("deux valeurs dans la meme facette ELARGISSENT le resultat", async () => {
    const linux = await list("/api/rooms?tech=linux&limit=1");
    const windows = await list("/api/rooms?tech=windows&limit=1");
    const both = await list("/api/rooms?tech=linux&tech=windows&limit=1");

    expect(both.pagination.total).toBeGreaterThanOrEqual(linux.pagination.total);
    expect(both.pagination.total).toBeGreaterThanOrEqual(windows.pagination.total);
    // Un OU, donc au plus la somme (les rooms portant les deux ne comptent qu'une fois).
    expect(both.pagination.total).toBeLessThanOrEqual(
      linux.pagination.total + windows.pagination.total,
    );
  });

  it("deux facettes differentes RESTREIGNENT le resultat", async () => {
    const linux = await list("/api/rooms?tech=linux&limit=1");
    const crossed = await list("/api/rooms?tech=linux&difficulty=easy&limit=1");
    expect(crossed.pagination.total).toBeLessThanOrEqual(linux.pagination.total);
  });

  it("chaque room rendue porte bien le tag filtre", async () => {
    const body = await list("/api/rooms?tech=linux&limit=100");
    for (const room of body.data) {
      expect(room.tags.technology.map((tag) => tag.slug)).toContain("linux");
    }
  });

  it("`?tech[]=` et `?tech=` sont equivalents", async () => {
    const bracket = await list("/api/rooms?tech[]=linux&tech[]=windows&limit=5&sort=az");
    const plain = await list("/api/rooms?tech=linux&tech=windows&limit=5&sort=az");
    expect(bracket.pagination.total).toBe(plain.pagination.total);
    expect(bracket.data.map((room) => room.code)).toEqual(plain.data.map((room) => room.code));
  });

  it("la cle d'equipe est acceptee quelle que soit sa casse", async () => {
    // `Red` en base parce que c'est la valeur du dataset. Replier `red` en entree
    // ne casse rien — contrairement a `rooms.code`, dont la casse part dans une URL.
    const lower = await list("/api/rooms?team=red&limit=1");
    const canonical = await list("/api/rooms?team=Red&limit=1");
    expect(lower.pagination.total).toBe(canonical.pagination.total);
    expect(lower.pagination.total).toBeGreaterThan(0);
  });

  it("le filtre de duree borne des deux cotes", async () => {
    const body = await list("/api/rooms?durationMin=30&durationMax=60&limit=100");
    for (const room of body.data) {
      expect(room.durationMinutes).not.toBeNull();
      expect(room.durationMinutes as number).toBeGreaterThanOrEqual(30);
      expect(room.durationMinutes as number).toBeLessThanOrEqual(60);
    }
  });

  it("un slug inconnu rend zero resultat, pas une erreur", async () => {
    const body = await list("/api/rooms?tool=cet-outil-nexiste-pas");
    expect(body.pagination.total).toBe(0);
    expect(body.pagination.totalPages).toBe(0);
    expect(body.data).toEqual([]);
  });
});

describe("recherche plein texte et repli trigramme", () => {
  it("un terme present passe par la recherche plein texte", async () => {
    const body = await list("/api/rooms?q=nmap&limit=5");
    expect(body.search).toEqual({ term: "nmap", strategy: "fulltext" });
    expect(body.pagination.total).toBeGreaterThan(0);
  });

  it("une faute de frappe bascule sur le repli trigramme", async () => {
    const body = await list("/api/rooms?q=nmapp&limit=5");
    expect(body.search).toEqual({ term: "nmapp", strategy: "trigram" });
    expect(body.data.map((room) => room.code)).toContain("furthernmap");
  });

  it("un terme absent des deux strategies rend une liste vide", async () => {
    const body = await list("/api/rooms?q=zzzzqqqqxxxx");
    expect(body.search?.strategy).toBe("trigram");
    expect(body.pagination.total).toBe(0);
  });

  it("la recherche se combine avec les filtres", async () => {
    const alone = await list("/api/rooms?q=linux&limit=1");
    const filtered = await list("/api/rooms?q=linux&difficulty=easy&limit=1");
    expect(filtered.pagination.total).toBeLessThanOrEqual(alone.pagination.total);
  });
});

describe("bornes d'entree", () => {
  it.each(["%00", "nmap%00linux", "%09nmap", "nmap%0A", "nmap%7F", "nmap%C2%85"])(
    "q=%s : refuse les caractères de contrôle avec un problème 400 sur /q",
    async (q) => {
      const response = await app.inject({ method: "GET", url: `/api/rooms?q=${q}` });
      expect(response.statusCode).toBe(400);
      expect(response.headers["content-type"]).toContain("application/problem+json");
      const problem = response.json<{
        type: string;
        status: number;
        errors: Array<{ path: string }>;
      }>();
      expect(problem.type).toBe("/problems/validation-error");
      expect(problem.status).toBe(400);
      expect(problem.errors.map((issue) => issue.path)).toContain("/q");
    },
  );

  it.each([
    ["/api/rooms?page=0", "/page"],
    ["/api/rooms?page=99999", "/page"],
    ["/api/rooms?limit=0", "/limit"],
    ["/api/rooms?limit=101", "/limit"],
    ["/api/rooms?sort=banana", "/sort"],
    ["/api/rooms?difficulty=trivial", "/difficulty"],
    ["/api/rooms?type=mystere", "/type"],
    ["/api/rooms?team=green", "/team"],
    ["/api/rooms?tech=MAJUSCULES", "/tech"],
    ["/api/rooms?durationMin=-1", "/durationMin"],
    ["/api/rooms?durationMin=60&durationMax=30", "/durationMin"],
  ])("%s -> 400 sur %s", async (url, path) => {
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(400);
    const problem = response.json<{ errors: Array<{ path: string }> }>();
    expect(problem.errors.map((issue) => issue.path)).toContain(path);
  });

  it("plus de 25 valeurs dans une facette est refuse", async () => {
    const many = Array.from({ length: 26 }, (_, index) => `tool=outil-${index}`).join("&");
    const response = await app.inject({ method: "GET", url: `/api/rooms?${many}` });
    expect(response.statusCode).toBe(400);
  });

  it("un terme de recherche de plus de 200 caracteres est refuse", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/rooms?q=${"a".repeat(201)}`,
    });
    expect(response.statusCode).toBe(400);
  });

  it("un parametre vide est traite comme absent, pas comme invalide", async () => {
    const body = await list("/api/rooms?q=&durationMin=&tech=");
    expect(body.pagination.total).toBe(EXPECTED_ROOMS);
    expect(body.search).toBeNull();
  });

  it("`__proto__` dans la chaine de requete ne pollue pas le prototype", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/rooms?__proto__[pollue]=oui&limit=1",
    });
    expect(response.statusCode).toBeLessThan(500);
    expect(({} as Record<string, unknown>).pollue).toBeUndefined();
  });
});

describe("/api/rooms/:code", () => {
  it("rend le detail complet d'une room", async () => {
    const response = await app.inject({ method: "GET", url: "/api/rooms/picklerick" });
    expect(response.statusCode).toBe(200);
    const room = response.json<{
      code: string;
      title: string;
      isActive: boolean;
      tags: { tool: unknown[] };
      categories: unknown[];
      trackSteps: unknown[];
    }>();
    expect(room.code).toBe("picklerick");
    expect(room.title).toBe("Pickle Rick");
    expect(room.isActive).toBe(true);
    // `categories` reste vide : aucune categorie n'est deduite des donnees
    // TryHackMe, et rien ne sera invente.
    expect(room.categories).toEqual([]);
    // Le NOMBRE de `trackSteps` ne s'assert pas ici. Il valait 0 jusqu'a la
    // phase 7, quand aucun parcours n'existait ; `picklerick` est depuis cite
    // par `01-fondamentaux.yaml`, et tracks.test.ts seme des fixtures en
    // parallele. Compter depuis ce fichier donnerait un resultat dependant de
    // l'ordre des workers. Quels parcours contiennent quelle room est couvert
    // par tracks.test.ts, qui maitrise l'etat des parcours.
    //
    // La FORME, elle, appartient a cet endpoint et s'assert ici.
    expect(Array.isArray(room.trackSteps)).toBe(true);
    for (const etape of room.trackSteps) {
      expect(etape).toMatchObject({
        trackSlug: expect.any(String),
        trackTitle: expect.any(String),
        stepPosition: expect.any(Number),
        stepTitle: expect.any(String),
        requirement: expect.stringMatching(/^(core|optional|bonus)$/),
      });
      // `note` est un texte editorial destine a l'utilisateur : present ou
      // `null`, jamais absent de la reponse.
      expect(etape).toHaveProperty("note");
    }
  });

  it("la casse du code est SIGNIFIANTE", async () => {
    // 14 des 714 codes portent des majuscules et l'URL TryHackMe en depend.
    // Accepter la forme repliee renverrait une room dont le lien sortant tombe
    // en 404 : mieux vaut refuser ici (ADR-0001 Q1).
    const exact = await app.inject({
      method: "GET",
      url: "/api/rooms/AIforcyber-aoc2025-y9wWQ1zRgB",
    });
    expect(exact.statusCode).toBe(200);
    expect(exact.json<{ code: string }>().code).toBe("AIforcyber-aoc2025-y9wWQ1zRgB");

    const folded = await app.inject({
      method: "GET",
      url: "/api/rooms/aiforcyber-aoc2025-y9wwq1zrgb",
    });
    expect(folded.statusCode).toBe(404);
  });

  it("le lien sortant se deduit du code sans alteration", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/rooms/AIforcyber-aoc2025-y9wWQ1zRgB",
    });
    expect(response.json<{ thmUrl: string }>().thmUrl).toBe(
      "https://tryhackme.com/room/AIforcyber-aoc2025-y9wWQ1zRgB",
    );
  });

  it("un code inconnu rend un 404 au format problem+json", async () => {
    const response = await app.inject({ method: "GET", url: "/api/rooms/nexistepas" });
    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toContain("application/problem+json");
  });

  it("un code de forme impossible rend un 400, pas un 404", async () => {
    const response = await app.inject({ method: "GET", url: "/api/rooms/avec%20espace" });
    expect(response.statusCode).toBe(400);
  });
});

describe("/api/rooms/batch — plusieurs codes en une requete", () => {
  type Batch = {
    rooms: Array<{
      code: string;
      title: string;
      durationMinutes: number | null;
      isActive: boolean;
    }>;
    missing: string[];
  };

  async function batch(codes: readonly string[]): Promise<{ status: number; body: Batch }> {
    const query = codes.map((code) => `code=${encodeURIComponent(code)}`).join("&");
    const response = await app.inject({ method: "GET", url: `/api/rooms/batch?${query}` });
    return { status: response.statusCode, body: response.json<Batch>() };
  }

  it("le segment statique l'emporte sur `/api/rooms/:code`", async () => {
    // Une priorite de routeur est un comportement de bibliotheque. Si Fastify
    // changeait d'avis, `batch` serait interprete comme un code de room et
    // rendrait un 404 : ce test le verrait.
    const { status, body } = await batch(["picklerick"]);
    expect(status).toBe(200);
    expect(body.rooms).toHaveLength(1);
  });

  it("rend les rooms demandees et NOMME les codes inconnus", async () => {
    const { status, body } = await batch(["picklerick", "nexistepas", "blue"]);
    expect(status).toBe(200);
    expect(body.rooms.map((room) => room.code).sort()).toEqual(["blue", "picklerick"]);
    expect(body.missing).toEqual(["nexistepas"]);
  });

  it("un code inconnu ne fait jamais echouer la requete entiere", async () => {
    // LE defaut que ce point d'entree existe pour supprimer : une progression de
    // 61 rooms ne doit pas devenir illisible a cause d'une entree fantome.
    const { status, body } = await batch(["nexistepas", "pas-davantage"]);
    expect(status).toBe(200);
    expect(body.rooms).toEqual([]);
    expect(body.missing).toEqual(["nexistepas", "pas-davantage"]);
  });

  it("la casse du code n'est jamais repliee", async () => {
    const exact = await batch(["AIforcyber-aoc2025-y9wWQ1zRgB"]);
    expect(exact.body.rooms.map((room) => room.code)).toEqual(["AIforcyber-aoc2025-y9wWQ1zRgB"]);
    expect(exact.body.missing).toEqual([]);

    const folded = await batch(["aiforcyber-aoc2025-y9wwq1zrgb"]);
    expect(folded.body.rooms).toEqual([]);
    expect(folded.body.missing).toEqual(["aiforcyber-aoc2025-y9wwq1zrgb"]);
  });

  it("un code demande deux fois rend une seule room et zero manquant", async () => {
    const { body } = await batch(["picklerick", "picklerick"]);
    expect(body.rooms).toHaveLength(1);
    expect(body.missing).toEqual([]);
  });

  it("un code INCONNU demande deux fois n'apparait qu'une fois dans `missing`", async () => {
    // Le cas precedent passe meme sans deduplication : la base ne rend qu'une
    // ligne de toute facon. C'est ici que la deduplication se voit — sans elle,
    // l'interface afficherait deux fois la meme entree fantome a l'utilisateur.
    const { body } = await batch(["nexistepas", "nexistepas"]);
    expect(body.missing).toEqual(["nexistepas"]);
  });

  it("accepte un seul code, qui n'est pas un tableau apres analyse", async () => {
    const { status, body } = await batch(["picklerick"]);
    expect(status).toBe(200);
    expect(body.rooms).toHaveLength(1);
  });

  it("la borne est de 200 codes, ecrite en clair", () => {
    // Le nombre est ECRIT ici, pas derive de la constante. Un test qui construit
    // son jeu d'essai a partir de la valeur qu'il verifie suit la constante
    // partout ou elle va : il ne verifie rien. Mesure : en portant
    // MAX_BATCH_CODES a 100000, la version precedente de ce test passait encore.
    expect(MAX_BATCH_CODES).toBe(200);
  });

  it("accepte 200 codes et refuse le 201e", async () => {
    const codes = Array.from({ length: 200 }, (_, index) => `code-inexistant-${index}`);
    const accepte = await batch(codes);
    expect(accepte.status).toBe(200);
    expect(accepte.body.missing).toHaveLength(200);

    const response = await app.inject({
      method: "GET",
      url: `/api/rooms/batch?${[...codes, "un-de-trop"].map((c) => `code=${c}`).join("&")}`,
    });
    expect(response.statusCode).toBe(400);
  });

  it("exige au moins un code", async () => {
    const response = await app.inject({ method: "GET", url: "/api/rooms/batch" });
    expect(response.statusCode).toBe(400);
  });

  it("refuse un code de forme impossible plutot que de le chercher", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/rooms/batch?code=avec%20espace",
    });
    expect(response.statusCode).toBe(400);
  });

  it("n'expose ni `raw` ni les colonnes internes", async () => {
    const { body } = await batch(["picklerick"]);
    const room = body.rooms[0] as Record<string, unknown> | undefined;
    expect(room).toBeDefined();
    expect(Object.keys(room ?? {}).sort()).toEqual([
      "code",
      "difficulty",
      "durationMinutes",
      "isActive",
      "thmUrl",
      "title",
      "type",
    ]);
  });

  it("un lot de la taille d'une progression complete tient en UNE requete", async () => {
    // Les codes viennent du CATALOGUE, pas des parcours. `tracks.test.ts` remplace
    // les trois parcours du produit par ses fixtures le temps de sa suite, et les
    // fichiers de test tournent en parallele : lire la roadmap ici rendrait ce
    // test dependant de l'ordonnancement. Ce qui est verifie est la TAILLE du
    // lot, pas son contenu.
    const catalogue = await list("/api/rooms?limit=100&sort=az");
    const codes = catalogue.data.map((room) => room.code).slice(0, 61);
    expect(codes).toHaveLength(61);

    const { status, body } = await batch(codes);
    expect(status).toBe(200);
    expect(body.rooms).toHaveLength(61);
    expect(body.missing).toEqual([]);
  });
});
