/**
 * #1178: a contrast with “the original GAN” or with one kind of GAN methods is
 * not a contrast with every paper of the GAN family, and “unlike most existing
 * 3D GANs, we leverage a generator, i.e., StyleGAN2 [29]” uses StyleGAN2. All
 * `published` sentences are from the Generative Adversarial Networks theme.
 */
import { describe, expect, it } from "vitest";
import {
  classifyS2Pair,
  type PairSignals,
  v1RelationFor,
} from "../../../src/lineage/classify/apiRelations.js";

type Cited = PairSignals["cited"];
const paper = (title: string, authors: string[], year: number, abstract?: string) =>
  ({ title, authors, year, abstract }) as Cited & Record<string, unknown>;

function rel(
  cited: Cited,
  contexts: string[],
  citingAbstract?: string,
  citingTitle = "Some Paper",
) {
  const r = classifyS2Pair({
    found: true,
    intents: ["background"],
    contexts,
    isInfluential: false,
    cited,
    citingTitle,
    citingAbstract,
  });
  return v1RelationFor(r.relation, { contrast: r.contrast, targetsCited: r.singleTarget });
}

const dcgan = paper(
  "Unsupervised Representation Learning with Deep Convolutional Generative Adversarial Networks",
  ["Alec Radford", "Luke Metz", "Soumith Chintala"],
  2015,
  "We introduce a class of CNNs called deep convolutional generative adversarial networks (DCGANs), and show their applicability as general image representations.",
);
const improved = paper(
  "Improved Techniques for Training GANs",
  ["Tim Salimans", "Ian Goodfellow"],
  2016,
  "We present new architectural features and training procedures for the generative adversarial networks (GANs) framework.",
);
const wgan = paper(
  "Wasserstein GAN",
  ["Martin Arjovsky", "Soumith Chintala", "Leon Bottou"],
  2017,
  "We introduce a new algorithm named WGAN, an alternative to traditional GAN training, that improves the stability of learning.",
);
const original = paper(
  "Generative Adversarial Networks",
  ["Ian Goodfellow", "Jean Pouget-Abadie"],
  2014,
  "We propose a new framework for estimating generative models via an adversarial process.",
);
const gcn = paper(
  "Semi-Supervised Classification with Graph Convolutional Networks",
  ["Thomas Kipf", "Max Welling"],
  2016,
);

const GROUP =
  "More recently, several successful paradigms of deep generative models have emerged, including the auto-regressive models [32, 16, 58, 44, 45, 19], Variational Auto-encoders (VAEs) [28, 27, 50, 64, 18], and Generative Adversarial Networks (GANs) [17, 5, 47, 49, 53, 33].";
const dcganCtx = [
  "It can be viewed as a plain unconditional DCGAN model [47] and serves as the ultimate baseline.",
  GROUP,
];
const improvedCtx = [
  "Following [53], we sample 50, 000 images from our model and use the code provided by [53]",
  GROUP,
  "We exactly follow the interface used in Improved GAN [53], in which the workers are given 9 images at each time and can receive feedback about whether their answers are correct.",
];
const wganCtx = [
  "Before we go into the details of TGAN, we briefly explain the existing GAN [5] and the Wasserstein GAN [1].",
  "[1] transformed the training of GAN into the minimization problem of Earth Mover’s distance, and proposed a more robust method to train both the generator and the discriminator.",
];
const SGAN =
  "Unlike the original GAN that uses a single noise vector to represent all the variations, our SGAN decomposes variations into multiple levels and gradually resolves uncertainties in the top-down generative process.";
const TGAN =
  "Unlike existing Generative Adversarial Nets (GAN)-based methods that generate videos with a single generator consisting of 3D deconvolutional layers, our model exploits two different types of generators: a temporal generator and an image generator.";

describe("abstract: the original work of a family", () => {
  it("published: Stacked GAN <- DCGAN, <- Improved Techniques", () => {
    expect(rel(dcgan, dcganCtx, SGAN)).toBe("baseline_only");
    expect(rel(improved, improvedCtx, SGAN)).toBe("baseline_only");
  });

  it.each([
    "Unlike the original GAN, our model has two generators.",
    "Unlike the vanilla GAN, our model has two generators.",
    "In contrast to the original GAN framework, our model has two generators.",
    "Unlike the original GAN model which has one generator, our model has two.",
    "Unlike the original GAN formulation, our model has two generators.",
    "Unlike the original GAN architecture, our model has two generators.",
    "As opposed to the original generative adversarial network (GAN), our model has two generators.",
  ])("weak for DCGAN: %s", (abstract) => {
    expect(rel(dcgan, dcganCtx, abstract)).toBe("baseline_only");
  });

  it("stays a contrast with the paper that gave the name", () => {
    const ctx = [
      "We briefly explain Generative Adversarial Networks (GANs) [17, 47].",
      "The value function of Goodfellow et al. [17] has a unique solution.",
    ];
    expect(rel(original, ctx, SGAN)).toBe("contrasts");
    const gcnCtx = [
      "Graph convolutional networks (GCNs) [8, 14] learn node features.",
      "Kipf and Welling [14] use a first-order filter for each of the layers.",
    ];
    expect(rel(gcn, gcnCtx, "Unlike the original GCN, our model samples neighbours.")).toBe(
      "contrasts",
    );
  });

  it("stays a contrast when a context cites the paper alone under the name", () => {
    const ctx = [...wganCtx, "We train it in the same way as the critic of the GAN [1] at first."];
    expect(rel(wgan, ctx, "Unlike the original GAN, our model has two generators.")).toBe(
      "contrasts",
    );
    const authorYear = [
      "We compare the critics of the two in depth, as in GAN (Arjovsky et al., 2017).",
    ];
    const pair = [
      "We compare the critics in depth, as in GAN (Arjovsky et al., 2017; Mao et al., 2017).",
    ];
    const s = "Unlike the original GAN, our model has two generators.";
    expect(rel(wgan, authorYear, s)).toBe("contrasts");
    expect(rel(wgan, pair, s)).toBe("baseline_only");
  });

  it.each([
    "Unlike the original Wasserstein GAN, our model has two critics.",
    "Unlike the original GAN and its followers, our model has two generators.",
    "Unlike a GAN, our model has no discriminator.",
    "Unlike the existing GAN, our model has no discriminator.",
    "Unlike conventional GAN training, our model needs no critic.",
    "Unlike the original GAN that Arjovsky et al. analyse, our model has two generators.",
    "Unlike the original GAN, our model has one critic, in contrast to the GAN with a clipped one.",
  ])("stays a contrast: %s", (abstract) => {
    expect(rel(wgan, wganCtx, abstract)).toBe("contrasts");
  });
});

describe("abstract: a kind of the family's methods", () => {
  it("published: Temporal GAN <- Wasserstein GAN", () => {
    expect(rel(wgan, wganCtx, TGAN)).toBe("baseline_only");
  });

  it.each([
    "Unlike existing GAN-based methods that generate videos, our model has two generators.",
    "Unlike GAN models that can generate videos, our model has two generators.",
    "Unlike most previous GAN approaches which synthesize speech, our model has two generators.",
    "Unlike prior GAN frameworks that edit faces by optimization, our model has two generators.",
    "In contrast to the recent GAN techniques that colorize sketches, our model has two generators.",
    "Unlike other GAN works that restore photographs, our model has two generators.",
  ])("weak for Wasserstein GAN: %s", (abstract) => {
    expect(rel(wgan, wganCtx, abstract)).toBe("baseline_only");
  });

  it.each([
    "Unlike existing GAN-based methods, our model has no discriminator.",
    "Unlike existing GAN-based methods that improve stability, our model has no critic.",
    "Unlike existing GAN-based methods that measure a Wasserstein distance, our model has no critic.",
    "Unlike existing Wasserstein GAN-based methods that generate videos, our model has no critic.",
    "Unlike existing GAN-based methods that generate with one network, our model has no critic.",
  ])("stays a contrast: %s", (abstract) => {
    expect(rel(wgan, wganCtx, abstract)).toBe("contrasts");
  });

  it("stays a contrast when what the cited paper is about is not known in full", () => {
    const cut = { ...wgan, abstract: "We introduce a new algorithm named WGAN…" } as Cited;
    const dots = { ...wgan, abstract: "We introduce a new algorithm named WGAN..." } as Cited;
    const none = { ...wgan, abstract: undefined } as Cited;
    for (const c of [cut, dots, none]) expect(rel(c, wganCtx, TGAN)).toBe("contrasts");
    const video = { ...wgan, abstract: "We train a video-to-video network." } as Cited;
    expect(rel(video, wganCtx, TGAN)).toBe("contrasts");
  });

  it("an abstract that builds on the paper still does", () => {
    const s = `${TGAN} We extend Wasserstein GAN with a temporal critic.`;
    expect(rel(wgan, wganCtx, s)).toBe("extends");
  });
});

// The review of #1179: a need, a means or a flaw is said of the whole family;
// only what the methods output makes them one kind of it.
describe("abstract: only an output narrows the family", () => {
  const gan = (title: string, author: string) => paper(title, [author], 2017, "We train networks.");
  const group = (name: string) => [
    `Several models have emerged, including ${name} [17, 47, 53].`,
    "Following [47], we sample 50, 000 images from our model.",
  ];
  const lsgan = gan("Least Squares Generative Adversarial Networks", "Xudong Mao");
  const iddpm = gan("Improved Denoising Diffusion Probabilistic Models", "Alex Nichol");
  const sgc = gan("Simplifying Graph Convolutional Networks", "Felix Wu");

  it.each([
    "Unlike existing GAN-based methods that require an adversarial discriminator, our model is trained by regression.",
    "Unlike GAN-based methods that use a single generator, our model has many.",
    "Unlike existing GAN-based methods that rely solely on labels, our model needs none.",
    "Unlike previous GAN models that suffer mode collapse, our model covers all modes.",
    "Unlike existing GAN-based methods which suffer mode collapse, our model covers all modes.",
  ])("stays a contrast with Wasserstein GAN: %s", (abstract) => {
    expect(rel(wgan, wganCtx, abstract)).toBe("contrasts");
  });

  it.each([
    [
      lsgan,
      "Generative Adversarial Networks (GANs)",
      "Unlike existing GAN-based approaches that need careful hyperparameter tuning, our model is easy to fit.",
      "Unlike existing GAN-based approaches that generate videos, our model is easy to fit.",
    ],
    [
      iddpm,
      "Denoising Diffusion Probabilistic Models (DDPMs)",
      "Unlike existing DDPM-based methods that require thousands of steps, our sampler needs ten.",
      "Unlike existing DDPM-based methods that generate videos, our sampler needs ten steps.",
    ],
    [
      sgc,
      "Graph Convolutional Networks (GCNs)",
      "Unlike existing GCN-based methods that use fixed neighbourhood aggregation, our model learns it.",
      "Unlike existing GCN-based methods that generate molecules, our model learns the aggregation.",
    ],
  ])("the same family with a need and with an output: %#", (cited, name, need, output) => {
    expect(rel(cited, group(name), need)).toBe("contrasts");
    expect(rel(cited, group(name), output)).toBe("baseline_only");
  });

  it.each(
    "generate synthesize synthesise produce create render reconstruct restore edit manipulate colorize colorise animate translate".split(
      " ",
    ),
  )("weak: methods that %s videos", (verb) => {
    const s = `Unlike existing GAN-based methods that ${verb} videos, our model has two generators.`;
    expect(rel(wgan, wganCtx, s)).toBe("baseline_only");
  });
});

describe("abstract: the cited abstract gives the name as its own", () => {
  const TITLE = "Human Motion Diffusion Model";
  const own =
    "In this paper, we introduce Motion Diffusion Model (MDM), a carefully adapted classifier-free diffusion-based generative model for the human motion domain.";
  const mdm = (abstract: string) => paper(TITLE, ["Guy Tevet", "Sigal Raab"], 2022, abstract);
  const s = "Unlike the original MDM, our model denoises in latent space.";

  it.each([
    [
      "numeric",
      [
        "Recent work uses Motion Diffusion Models (MDM) [12, 14, 20].",
        "Following [14], we use the HumanML3D dataset for all of the experiments.",
      ],
    ],
    [
      "author-year",
      ["Recent work uses diffusion, as in MDM (Tevet et al., 2022; Chen et al., 2023)."],
    ],
  ])("the paper that gave the name stays the original: %s", (_name, ctx) => {
    expect(rel(mdm(own), ctx, s)).toBe("contrasts");
    expect(rel(mdm("We generate human motion with a transformer."), ctx, s)).toBe("baseline_only");
  });
});

describe("unlike A, we use a thing, i.e., the cited work", () => {
  const stylegan2 = paper(
    "Analyzing and Improving the Image Quality of StyleGAN",
    ["Tero Karras", "Samuli Laine"],
    2020,
  );
  const other = "8 shows our method’s results for style mixing with the same latent codes [27–29].";
  const sg = (s: string, abstract?: string) => rel(stylegan2, [other, s], abstract);

  it("published: Efficient Geometry-aware 3D GANs <- StyleGAN2", () => {
    const s =
      "First, unlike most existing 3D GANs, we directly leverage a 2D CNN-based feature generator, i.e., StyleGAN2 [29], removing the need for inefﬁcient 3D convolutions on explicit voxel grids.";
    expect(sg(s)).toBe("baseline_only");
    // No other strong relation takes its place.
    expect(sg(s, "We extend StyleGAN2 with a neural renderer for geometry.")).toBe("baseline_only");
  });

  it.each([
    "we use a 2D generator, i.e., StyleGAN2 [29].",
    "we simply adopt the 2D generator, namely StyleGAN2 [29].",
    "we also employ a 2D generator, namely, the StyleGAN2 [29].",
    "we utilize a 2D generator, i.e., StyleGAN2 (Karras et al., 2020).",
    "we instead leverage a 2D generator, i.e., StyleGAN2 [29].",
  ])("weak: Unlike 3D GANs, %s", (main) => {
    expect(sg(`Unlike most existing 3D GANs, ${main}`)).toBe("baseline_only");
  });

  it.each([
    "Unlike StyleGAN2 [29], we use a 3D generator, i.e., EG3D, for the geometry.",
    "Unlike the 2D generators of Karras et al., we use a 3D generator, i.e., StyleGAN2 [29] in 3D.",
    "Unlike 2D generators [29], we use a 3D generator, i.e., StyleGAN2 [29] in 3D.",
    "Unlike 3D GANs, we do not use a 2D generator, i.e., StyleGAN2 [29].",
    "Unlike 3D GANs, we use a smaller model than the 2D generator, i.e., StyleGAN2 [29].",
    "Unlike 3D GANs, we avoid the 2D generator, i.e., StyleGAN2 [29].",
    "Unlike 3D GANs, we use a 2D generator, i.e., StyleGAN2 [29], but without its mapping network.",
    "Unlike 3D GANs, we use a 2D generator, i.e., StyleGAN2 [29], and replace its mapping network.",
    "Unlike 3D GANs, we use a 2D generator, e.g., StyleGAN2 [29].",
    "Unlike 3D GANs, we use a 2D generator, i.e., PGGAN [25], and train it like StyleGAN2 [29].",
    "Unlike 3D GANs, our renderer is small, i.e., StyleGAN2 [29] is larger.",
  ])("stays a contrast: %s", (s) => {
    expect(sg(s)).toBe("contrasts");
  });
});

describe("the theme's correct contrasts stay", () => {
  it.each([
    [
      "Temporal Generative Adversarial Nets with Singular Value Clipping",
      paper(
        "Generating Videos with Scene Dynamics",
        ["Carl Vondrick", "Hamed Pirsiavash", "Antonio Torralba"],
        2016,
      ),
      "Unlike the existing video generator that generates videos with 3D deconvolutional layers [44], in our proposed model the generator consists of two sub networks called a temporal generator and an image generator (Fig.",
      TGAN,
    ],
    [
      "The Hessian Penalty: A Weak Prior for Unsupervised Disentanglement",
      paper(
        "Unsupervised Discovery of Interpretable Directions in the GAN Latent Space",
        ["Andrey Voynov", "Artem Babenko"],
        2020,
      ),
      "While Voynov and Babenko [40] simultaneously learn a randomly-initialized regression and classification network to reconstruct Awi and ⌘ from G(z) and G(z + ⌘Awi), we directly optimize",
      undefined,
    ],
    [
      "Semantic Hierarchy Emerges in Deep Generative Representations for Scene Synthesis",
      paper(
        "GAN Dissection: Visualizing and Understanding Generative Adversarial Networks",
        ["David Bau", "Jun-Yan Zhu"],
        2018,
      ),
      "Unlike Bau et al. (2019) which focuses on the intermediate ﬁlters, our work quantitatively explores the emergence of multi-level semantics inside the very early latent space.",
      undefined,
    ],
  ])("%s", (title, cited, s, abstract) => {
    expect(rel(cited, [s], abstract, title)).toBe("contrasts");
  });
});
