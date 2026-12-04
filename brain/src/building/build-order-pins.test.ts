import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { skillUsage } from "../actions.ts";
import type { Facing, WorldCell } from "./blueprint.ts";
import { projectCells } from "./cells-hash.ts";
import { catalogueLine, planTemplate, type HousePlan } from "./plan.ts";
import { familiesOf, housesOf, TEMPLATES, type Template } from "./templates.ts";

const FACINGS: readonly Facing[] = ["north", "south", "east", "west"];
const DOOR = { x: 0, y: 64, z: 0 };

const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** The call's own order: `projectCells` sorts a list, so each cell is projected alone and the list keeps its order. */
const ordered = (cells: readonly WorldCell[]) => cells.map((cell) => projectCells([cell])[0]);

/** Key order is part of the pin on purpose: stages, bills, sign and roof top are hashed as the producer builds them, so a reorder of keys turns a pin red. */
function planRecord(plan: HousePlan) {
  return {
    batches: plan.batches.map(ordered),
    stages: plan.stages,
    bills: plan.stages.map((stage) => plan.stageBill(stage)),
    sign: plan.sign,
    roofTop: plan.roofTop,
  };
}

/** The hashes below were taken at commit 608ad01f with a clean tree: `PINNED_PLANS` for every house at every facing, door at 0 64 0. The two walls (stone-wall, log-palisade) were added at the T6a commit (59265e6f), their anchor on the same site cell. */
const PINNED_PLANS: Readonly<Record<string, string>> = {
  "adobe-pueblo north": "6cb59c4acc662e4f2c76a7f27287ece63d97b4c41cc30faaa3902ff549a68f68",
  "adobe-pueblo south": "e536afebde11e54c2c36d84cfe4821d052c3e136266a5e329eb85c4b035a58fe",
  "adobe-pueblo east": "0c689963f6fc299bc0a1a8d9674335451982b7acbee083b3c5f38b6953651f90",
  "adobe-pueblo west": "44f69245b2b5737eed91a3e35dd1566b48fb7271afc9a39ee3347c61f1e2ea52",
  "hanok north": "f3c11736aeb570e3af86c6557d30fd699e137220bfc8750fea5bd1e46aaa29f0",
  "hanok south": "464344bd52133127b90851eed62b57c644896271a09ca414f0843b2778d525af",
  "hanok east": "9c090d395b720dfd74df1e435438c4be64991c504a0939bc1528ba86d5852202",
  "hanok west": "8d213ec51f99f56ae373471c6b584722727f90f35f883741f565a79e6215d000",
  "japanese-medium north": "5f0ea374f2172a1103622e10914bd1aa55a17c93ca0686be088e80d807ea2d7e",
  "japanese-medium south": "8b7341a06d569abb63979d5629e652f8819c57f4baa9b461a3da89fde949b28f",
  "japanese-medium east": "e352d811fc3bb41fa5ee478ae741e1e0ed30c58440faa6670dfd83df74369297",
  "japanese-medium west": "02af3804cc5a1e05ed16e62a312134d3a2d2da6c954974cdcda0e5b7128dae79",
  "japanese-small north": "14026f86690d81b72637349aae66cf26ca49ebfa67d26594cd85cf2148fc6ac6",
  "japanese-small south": "ca3295b5b07a0c9e1ba7077a99d804b3a4aae41482bacf4ce4e89b3081868248",
  "japanese-small east": "b516f18eae18246f6ead3f294ecad40f8c9b0e74283fcdd4ad132a80273ad66f",
  "japanese-small west": "10301d6512ba853bd974f17f71505a8540492637c87ccda914cb3b7d37835013",
  "log-cabin north": "5b362d237b9f092aaddce9593160ad1f00cfd7742a10ecc9aa25183f235bceac",
  "log-cabin south": "d4c9f0ee9d8e72ade988370d3557be370d40e427f4d647952902225aa8544011",
  "log-cabin east": "8bd588f4e87de823a695c5e07ba1b75738867b130ca2a56141478ed7048bfaf9",
  "log-cabin west": "13b53de0ebe928e784719939a6023b658489cb67502d5d1a080a936dddb85e0b",
  "medieval-medium north": "7467be2e7faa42a6a6ff260b9df52e22d27e4250c280a90004a5f8867e76d95f",
  "medieval-medium south": "fb773bda79a997cf803b06ec5f4f2f53ae658c900a42c32a0e27e1f10cfa3bf4",
  "medieval-medium east": "bd554fa230746e7cadcb13e654896781b3dd952819f043bdff3b9531b6de82cc",
  "medieval-medium west": "09395683fc51a7ce00be403cb1e29a83dec97ff74d276485c63bd3c09016d823",
  "medieval-small north": "e02d6be627981f9115b2d290a233ba46acc0e04456b7446e4a83c83324b0de0b",
  "medieval-small south": "5674ba7c4080503c39749574374a5d720153599f2cd972adc8c9d21631152704",
  "medieval-small east": "57da16857059fb7e15e81b2973a2f7682833c0275119c55c186172273af88c9c",
  "medieval-small west": "a095d47cac6d4de2801e09e64ac6c6a0ed28f794162ac3c40ef2184e7cc0f026",
  "minka north": "e8d82b317354110c0ae4042f0351245c16d4489b727d86b8e01d2f46a2501fe9",
  "minka south": "c2c9c3c19a86a0269e17785d43313dfbc6707385e995a4fb4907031e9b1b1aa0",
  "minka east": "2eee50d119212c21cb574c5d57dee36f7cac67e94e5014c384d33815581ff338",
  "minka west": "8fdd52c7f88f9ed326752c8c3a4d7feff7f92996f7519a264262af69ee5807cd",
  "ndebele-house north": "5173b9423c785701691c46f08ef5e2a25995de77a2db244127b5f1a2f86ee57e",
  "ndebele-house south": "7d29071d5fe2888d6bc91da6973399ea972b1b3358d6067578f2578efa59ae0d",
  "ndebele-house east": "7556468931c66322046bed2964aa468a98ad816af9c7ce807865de8478ee7b87",
  "ndebele-house west": "da442808ed7262820a3dd1f70f610c4206ae93aa4085d1d7d972827b88af2715",
  "pagoda-house north": "89fd88fdf9034a8fa646d923dfb1f06b2134ea29bf77e5d8d22f6ae4f7a6fbc3",
  "pagoda-house south": "f7f7d24a4884f4c6a1a2b7664c2e4a53aba4f48520fe7f55603121433c7045f9",
  "pagoda-house east": "f5257bdf5b7847a88b3e4916e4d523cbf690f89877921fe90e414aa6269a3143",
  "pagoda-house west": "8856dc0219ac64b89c3b4c570ce6d8e89f47d0db16a123631530c7111bcd1846",
  "rondavel north": "f3c6f8280f629f759c53146fb09bc8a18519f7b746358ce60958ad65b77eb5b0",
  "rondavel south": "1ee0a3ef2055c33998f8d54407f1e31579b729268d1a7bef81ad23d009924147",
  "rondavel east": "595f9aec9063ffc4d49e5431913830a7035c39cb29d8cc34cca5428664267363",
  "rondavel west": "058c4fe82e5196c11dc82f58d3000fab6f378dcf7e60284eafd64f0c5a0f38c3",
  "rustic-medium north": "bc852dcd963d2460caa91e95884533289fed1feda8c3892b878f9f830b7be8d7",
  "rustic-medium south": "3ffd2a2d3a9c0938c13ffe3ac928f20584833c2b69d8ead1c162948bfc62916f",
  "rustic-medium east": "0ac34aa419601978c8684f91462f5fd45215d8fa6c0b66bfb0f31a95ef139113",
  "rustic-medium west": "9e1ab1f016f6d7a44ed2cc420a370a5c0152254862a95f2d9986469282c873e2",
  "rustic-small north": "86114c9c34b06d8ee29a3058097cb6633d6ac07a009a01df331aa0e029b26329",
  "rustic-small south": "737c53cc2303e00bee8c6796f972f1cc38a77b7a0eeb571a03616eaf3f3372cc",
  "rustic-small east": "598c7891745920349c3d16dc689848ebdd2802e719fc165d91ac5df7d5c50510",
  "rustic-small west": "b99c914d83fb1cccf7872b31bd1daa9561180d45ab451412f60dd568746ec595",
  "sahel-mud-house north": "d809d76918bd9d8366144b82302dd4bd6fde4bb6913527ee6905074856c5eb48",
  "sahel-mud-house south": "9745daafc51afab67ecaf57226cc05af9045fd865ee3ef5e35c1ccd5212d6ea0",
  "sahel-mud-house east": "1c5cf6790201bc859bc92c2c049a70acbdbb486b4797edccc75161f78972c583",
  "sahel-mud-house west": "7fbe70caaa3931a286da9ac1193107029593d96dcb1624051dc302de85c2dfae",
  "saltbox north": "e57f69bfcde1a9be556aaf68e407990e74993e83898089f1bb54ba7792d4070d",
  "saltbox south": "4ff980b1f27645f387eff9c02acc9b9d309ae911f6014d0c9ec382c1ceeebc60",
  "saltbox east": "945a6d826a76df34f617cb7935dbe5065dbfeb4097d59541ed791bca6674a483",
  "saltbox west": "9c36529fa4dac095e096d5ededfa1285d708002e8edbc42083b58087041b9a75",
  "stone-wall north": "edd69ebc6229ef60eedc685f7c321e6c54467c25e9c38187bcd1cd8047f92230",
  "stone-wall south": "2e4219721c8e07e652b5140e967aaf507c869033327d162bf385872e7a1b54f0",
  "stone-wall east": "8b7dbe00dd4a4125e1c31908bcd0735e9acfab7065fe4c5c6d1f1ad6ba3f2d6d",
  "stone-wall west": "dbd87a5ea11b9fb264cf35887ac5c6527aad46e62675e3d6860acc6d91d353ec",
  "log-palisade north": "82f8049c99db9832f8274aad0d337618d6498fdf848aed86df537448b7c37ebe",
  "log-palisade south": "fc0fe51486a463ae92c1f15c6be5de863d7a8e3e63d71de80b7baab1cce13f59",
  "log-palisade east": "84ed8afc8cb632c9a9b193147f3529b7c9e26a4fc826310f2547a709710b7a92",
  "log-palisade west": "36f0a9879b0de8e91b3712db1c3aef2868b0cabe811c16ea44683e752fd1276b",
};

/** `PINNED_MATERIALS`: every template built with cobblestone walls and roof (`materials`), facing north: the houses at 608ad01f, the two walls at the T6a commit. */
const PINNED_MATERIALS: Readonly<Record<string, string>> = {
  "adobe-pueblo": "238029827f86a75cef37eeba1d896d6dd49e552e730413b49b378742cd405b39",
  "hanok": "ca0e72da9c12ff55c09248dee898d6e57dc0af9c1f77a34c1c546c53695efeda",
  "japanese-medium": "15dce4548f3a481c835dfe557bcec401e94b92b87ef29817c79c45e85a8f3f10",
  "japanese-small": "84eb6f469fb56b84d80b9126a6e68688e3a7a845cf871065516f99cd84ddd92a",
  "log-cabin": "cd79f28c81a44af3ed9686dab0fb49bf1ce31bdfdb92857572b2f63c9525a156",
  "medieval-medium": "b4ee79d13ebba744e7d643c70c7c847c04d7006aefa5aab3aa125d92a687ed01",
  "medieval-small": "736379665cc7078a97614fbdf2b2a12ce75232753d59cfd0f356d3742d96b97d",
  "minka": "c371ab44d9f829a7a3f89716473487b2e2b5687a774df2b8b94740d5e3105f53",
  "ndebele-house": "aff7efc8ec434216c9c295be784e9c5124fde18a726fd89ea52435f7c7984855",
  "pagoda-house": "015d13dd5615280bc4f2ec1243a6d81d92c5c30fe18e7046dc39f1cab6f071c9",
  "rondavel": "6507902201d7f0730efe51004b3daaca4dd21a46893fbd5fd5144753bd074f53",
  "rustic-medium": "b4ee79d13ebba744e7d643c70c7c847c04d7006aefa5aab3aa125d92a687ed01",
  "rustic-small": "736379665cc7078a97614fbdf2b2a12ce75232753d59cfd0f356d3742d96b97d",
  "sahel-mud-house": "36ceb9de63c7cfd68860554831a3b85380f8ec2b7a421d9c495e7b48ba81a35e",
  "saltbox": "c58dbc00b7dd984c47788526fc699dbbbf8b2cb62d1b7e1908c5d075fc269b8c",
  "stone-wall": "edd69ebc6229ef60eedc685f7c321e6c54467c25e9c38187bcd1cd8047f92230",
  "log-palisade": "82f8049c99db9832f8274aad0d337618d6498fdf848aed86df537448b7c37ebe",
};

/** `PINNED_USAGE`: the full build usage line of each family as it is now, re-taken with the walls clause (T10) and the send-first order (plan a3 T16). */
const PINNED_USAGE: Readonly<Record<string, string>> = {
  "africa": "c9f3142e73d9cd62474196b8e7fa04b0bdabc6d2eb31023a293a04e818f5c475",
  "east-asia": "67187ddb63838cbc15fc9536459fef99a51574cf89a64f814b2bd756097f946f",
  "europe": "8bbe82168782a5cfb9828d1400c311fba7fea5a41b071d52628f614378bda080",
  "north-america": "be4e75e732e7044bd1aa8495bce7671dcc38ddf4abf0a8dd6ff3a76aff08e583",
};

/** `PINNED_HOUSE_USAGE`: the houses-only build usage line of each family, at 608ad01f: the house text the walls clause leaves as it was. */
const PINNED_HOUSE_USAGE: Readonly<Record<string, string>> = {
  "africa": "647c71af4ac48220796a9e02a01cd82bb9eaf1fea514e3066c0071fe86326901",
  "east-asia": "08912462c800aeee42f1c3020c10c93cae6511cc99f6b44fac4d7fbff3e554fd",
  "europe": "d5085150b1b8617c6040ad9e3cbe3022224dcbce2fc547d2e63464b6ae2aa7b9",
  "north-america": "c19def7454fab9103dbdef4b6a8fbf3908d5fcb067cf4e632dfb0439941d9f02",
};

/** `PINNED_CATALOGUE`: the catalogue line of each shipped house, at 608ad01f (walls have no catalogue line in the house lists). */
const PINNED_CATALOGUE: Readonly<Record<string, string>> = {
  "adobe-pueblo": "2e8ab8e7ec1c8bcc66bd15eac495f025f3f644111d694021c932210e59afe9c7",
  "hanok": "38c3d2fd20898535a5f5228a1f01ff299554ae89f264343c17f0b6a34713221f",
  "japanese-medium": "061ef860517054f7d1f7f87ab23659bf783a340a0232388b4af8196720b02256",
  "japanese-small": "d0f4b0aca60c3bcc69a9daab48ad5bb3f9074c5d926e5bb351f315de64d00914",
  "log-cabin": "563dd15ff2710a09acd396b2d611c7691f004544f34908713fdd2402a972e047",
  "medieval-medium": "9f9d36dbd7f82bd905f83200b315c5d3036b39393825e334af58d6667d6448f4",
  "medieval-small": "35271ff2c964bdfe6d5417ceeb57084a7cc4656a04495df934b91a541691a301",
  "minka": "5c35a1f3d3dd7f144f0ace51898ff3052e737955a969052360f119d7f398bd88",
  "ndebele-house": "dadb3b9cd2e5c12ca8c1a99c9aa62e3a98e00c67c8872df249a284c06d36813c",
  "pagoda-house": "e160cb9097b3ee565a82e2f3be8e7e72afe91db54ff988aff33f9469f81a09e5",
  "rondavel": "076d37982b831322975e14f1d5377fa2da5c20a5d0aa43fc9ab6f9aa7122107b",
  "rustic-medium": "3e65adb8b8feb77ac73d3187785ccfbad775afc703b70126a09f34f2d1b8f878",
  "rustic-small": "d4be1ed3b8ec991b60a2106de333e313236ab47f24f298180fb0198af2ea81cd",
  "sahel-mud-house": "779a5f66bcb5532e337e84c39ccf498c651f1158738ea13ea7d99b656729e146",
  "saltbox": "2ad5663100dcedec732ad2c0c465252f594c9da1dedc6667577d1653400d080c",
};

const templateIds = [...TEMPLATES.keys()].sort();

test("every shipped template's calls, stages, bills, sign and roof top are pinned at every facing", () => {
  assert.equal(Object.keys(PINNED_PLANS).length, TEMPLATES.size * 4);
  for (const id of templateIds) {
    for (const facing of FACINGS) {
      const key = `${id} ${facing}`;
      const plan = planTemplate(TEMPLATES.get(id)!, { door: DOOR, facing });
      assert.ok(key in PINNED_PLANS, key);
      assert.equal(hashOf(planRecord(plan)), PINNED_PLANS[key], key);
    }
  }
});

test("a house built with other blocks keeps its pinned calls", () => {
  assert.equal(Object.keys(PINNED_MATERIALS).length, TEMPLATES.size);
  for (const id of templateIds) {
    const plan = planTemplate(TEMPLATES.get(id)!, { door: DOOR, facing: "north" }, { wall: "cobblestone", roof: "cobblestone" }, {});
    assert.ok(id in PINNED_MATERIALS, id);
    assert.equal(hashOf(planRecord(plan)), PINNED_MATERIALS[id], id);
  }
});

/** The shipped houses alone: the pinned build lines are the houses' lines, the walls clause (T10) comes after them. */
const HOUSES_ONLY: ReadonlyMap<string, Template> = new Map([...TEMPLATES].filter(([, template]) => template.structure === "house"));

test("every family's build usage line is pinned", () => {
  const families = familiesOf(TEMPLATES);
  assert.equal(Object.keys(PINNED_USAGE).length, families.length);
  for (const family of families) {
    assert.ok(family in PINNED_USAGE, family);
    assert.equal(hashOf(skillUsage("build", family)), PINNED_USAGE[family], family);
  }
});

test("every family's houses-only build line is unchanged by the walls clause", () => {
  for (const family of familiesOf(TEMPLATES)) {
    assert.ok(family in PINNED_HOUSE_USAGE, family);
    assert.equal(hashOf(skillUsage("build", family, HOUSES_ONLY)), PINNED_HOUSE_USAGE[family], family);
  }
});

test("every family's build line is its pinned houses' line, then the walls clause (plan 2026-11-29-build-engine-stages-order-registry-a1 T10)", () => {
  for (const family of familiesOf(TEMPLATES)) {
    const line = skillUsage("build", family);
    assert.ok(line.startsWith(`${skillUsage("build", family, HOUSES_ONLY)}. Walls: {"skill":"build","structure":"wall"`), family);
  }
});

test("every shipped house's catalogue line is pinned", () => {
  const houses = housesOf(TEMPLATES);
  assert.equal(Object.keys(PINNED_CATALOGUE).length, houses.length);
  for (const house of houses) {
    assert.ok(house.id in PINNED_CATALOGUE, house.id);
    assert.equal(hashOf(catalogueLine(house)), PINNED_CATALOGUE[house.id], house.id);
  }
});
