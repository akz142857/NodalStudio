# Agents 头像考据与生成提示词

## 正式头像素材

使用内置 ImageGen。特斯拉和毕加索采用用户通过附图选定的透明版本。参考素材为项目内原有头像拼图和每个人物的单张风格参考。原有 12 张逐张用自身图像作为编辑输入。最终导出到 `apps/frontend/src/assets/agent-avatars/`，均为带 Alpha 的 256 × 256 WebP。头像底色在注册表中配置。

### 新增 18 张的考据

- 伽利略按晚年肖像提炼高额、白胡须和立体眉骨，并用肩侧望远镜表现研究领域。居里采用照片里常见的中分束发与高领。诺特保留圆眼镜，赫歇尔的辨识重点是聚拢的帽冠和帽檐。[伽利略肖像档案](https://catalogue.museogalileo.it/multimedia/GalileosPortraitsBis.html) · [居里博物馆](https://curiotheque.musee.curie.fr/s/en/item/15175) · [高等研究院诺特档案](https://www.ias.edu/sites/default/files/library/RefugeForScholars.pdf#page=13) · [格林尼治赫歇尔肖像](https://www.rmg.co.uk/collections/objects/rmgc-object-146009)
- 外貌资料有限的历史人物采用同时代的正面胸像演绎，以服饰和研究主题建立辨识。班纳克的小历书指向真实馆藏，人物面容是原创。阿尔萨特的深色教士服和净面参考墨西哥国立自治大学刊载的历史图像。[史密森学会的班纳克历书](https://blog.library.si.edu/blog/2017/02/15/americas-first-known-african-american-scientist-mathematician/) · [墨西哥国立自治大学阿尔萨特资料](https://www.analesiie.unam.mx/index.php/analesiie/article/download/1139/1126#page=30)
- 始祖鸟抓齿、翼爪和细长骨尾。真猛犸象突出厚毛、低耳和向内回旋的长牙。三叶虫采用背视角，使背甲的中央轴和两侧纵瓣一目了然。[自然历史博物馆的始祖鸟资料](https://www.nhm.ac.uk/discover/dino-directory/Archaeopteryx.html) · [美国自然历史博物馆的猛犸资料](https://www.amnh.org/explore/news-blogs/mammoth-mastodon-differences) · [史密森学会的三叶虫形态资料](https://repository.si.edu/server/api/core/bitstreams/8f5bc924-c0a0-47a1-ac7e-7ffbb3fb0916/content#page=75)
- 麒麟按鹿形、鳞甲和蹄构造。西摩格取《列王纪》传统的守护神鸟，识别点在铜蓝羽冠和长尾翎。羽蛇用围绕头部的羽冠和无肢盘曲蛇身，造型参考中部美洲图像传统。[大都会艺术博物馆的麒麟](https://www.metmuseum.org/art/collection/search/51363) · [《伊朗百科全书》的西摩格条目](https://www.iranicaonline.org/articles/simorg/) · [大都会艺术博物馆的羽蛇](https://www.metmuseum.org/art/collection/search/320347)

### 新增头像提示词

内置 ImageGen 每个头像单独生成。风格输入为已定稿的 14 张头像拼图。以下共同约束、构图段落和角色段落依次组成对应的生成提示词。

Use case: stylized-concept. Generate exactly ONE square original Nodal Studio Agents avatar. The supplied contact sheet shows the existing series only as a style and crop reference. Draw ONE new subject, no grid. Match the series' centered studio composition, smooth softly modeled matte 3D forms, neutral frontal studio illumination, clear mature character design, soft material texture, controlled color, and one strong recognizable silhouette feature, as bold as the existing wave-shaped hair and sculptural hairstyles. Detailed enough for high-quality artistic rendering, with large shapes legible at 36 pixels. Illustrated stylized studio sculpture with quiet expression and natural adult proportions where applicable, no photographic skin pores, glossy figurine finish or busy lines. Keep everything essential within top and side margins for 26% corner rounding. Subject fills roughly 78% of tile width. Real alpha, completely and genuinely transparent outside the entire figure, including gaps in the silhouette. The application applies background color separately. No background of any kind, backdrop ring, sticker edge, cast ground shadow, checkerboard, backdrop plates, card frame, UI, text, badges, trademark, copying of a historical image or recognizable existing adaptation.

**历史人物构图**

Use a front-facing close head-and-shoulders bust with a slight turn if useful. Eyes in the center band around 49–53% of height; silhouette starts near 9%; young and old faces have distinct proportions. Shoulders meet the bottom frame, never a floating bust. An accessory is optional only where specified and should remain compact and visually connected near a shoulder so the face reads first.

**史前与神话生物构图**

For this nonhuman avatar center the identifying face, head and shoulder or main body. The single creature reads as an avatar with the same subject lighting and artistic finish as the humans. Keep identifying structures clear and fully inside the silhouette safe area; wings, horns, crown and trunk comfortably in frame. Avoid cartoon baby proportions.

#### 张衡

Eastern Han astronomer and engineer Zhang Heng, imaginative Chinese adult period interpretation. Give him a dignified square jaw, narrow focused eyes, small straight moustache and a short tapered beard. Make his strong outline a tall folded charcoal Han official's textile cap, with a broad angular fold rising from a tight band, no wide Ming wings. Dark muted teal crossed collar, understated brocade edge, one small bronze armillary instrument with three distinct interlocking rings tucked next to his shoulder, never behind the head. Distinguish him from Taoist Brows, no fantastical extended eyebrows.

#### 关孝和

Seki Takakazu, Edo-period Japanese classical mathematician, imaginative period interpretation. High, deliberately exaggerated smoothly shaven forehead, dark hair brushed back into a small knot, calm slightly skeptical almond eyes, austerely thin moustache and narrow pointed chin beard. Two sharp folds make a recognizable silhouette in a deep indigo restrained Edo kimono collar. Small tied bundle of four different-length pale bamboo counting rods tucks vertically at the lower shoulder, distinct enough to read as rods. No samurai armor, swords, fantasy robes or modern glasses.

#### 阿里亚巴塔

Aryabhata, early classical Indian astronomer and mathematician, original Gupta-age period interpretation. Young adult with strong deep-set eyes, high straight cheekbones, smooth warm umber skin and dark thick swept curls deliberately gathered into one bold asymmetric crown, no beard. A sweep of rust saffron cotton draped over one shoulder and a little dark copper circular star dial with visible radial marks just inside the opposite shoulder, with no text or modern clock hands. Make the one-side garment, massive dark curl wave and alert young face distinct from a turbaned priest or king. No jeweled crown, royal insignia or sacred markings.

#### 伊本·海赛姆

Ibn al-Haytham, medieval Arab scholar of light, original period interpretation. A lean deliberate face with a high straight nose, small sharp dark eyes and a short deep-brown V beard; a tall ivory linen wrapped turban with a single bold asymmetrical crossing fold; charcoal high-neck garment. A palm-sized unadorned dark wooden pinhole box with one circular brass aperture is nestled next to one shoulder. A subtle sharp shaft of cool edge light crosses only his own cheek and collar, clearly bounded by the transparent silhouette. Emphasize the contrast of ivory and deep charcoal, different from a wide blue head wrap.

#### 比鲁尼

Al-Biruni, Khwarazmian geodesist and astronomer, imaginative historically grounded Central Asian period interpretation. Broad sturdy face, curious dark eyes, emphatically fan-shaped salt-and-pepper beard with clear broad locks, low layered deep lapis-blue cloth head wrap rather than white or a very high turban, teal and russet layered collar. Make the recognizable accessory a compact brass sighting quadrantal arc, like a small quarter circle with a rigid straight edge and a couple of broad engraved ticks, held low alongside one shoulder; no floating symbols. Steady exploratory gaze. No gold crown.

#### 希帕提娅

Hypatia, late-antique Alexandrian mathematician and philosopher, original invented likeness appropriate for a mature Greek-Egyptian intellectual of about forty. Distinctive flattened dark braid twines across the crown in two strong intersecting bands with little ringlets at the nape, dark brows, a firm long nose, engaged assertive gaze. Warm Mediterranean skin, ivory linen drape at one shoulder over dark sea-green garment. A palm-sized dark slate at one shoulder with three broad simple chalk conic arcs, no letters. Keep her body dignified and practical, no glamour crown, stars or Cleopatra-style costume.

#### 伽利略

Galileo Galilei late in life, based on broad familiar traits described in historical sources, original pose. Broad high partly bald forehead with small wavy gray-white tufts at temples, penetrating eyes under strong arcing eyebrows, heavy slightly aquiline nose, memorable short broad grizzled white beard dividing subtly into two clear curls, white moustache. Black early 17th-century Italian scholar's robe and simple wide white falling collar, one short wood and brass telescope rising diagonally at his shoulder, restrained scale. No starry background, glasses or priestly cap.

#### 玛丽·居里

Marie Skłodowska Curie, original avatar drawn from her recognizable adult features, strong forehead, fine firm lips, very focused heavy-lidded eyes, faintly tired but resolute expression, center-parted soft brown hair with gray highlights swept to a tightly pinned low Edwardian bun. Make the swept flattened peaks of her hair and exceptionally high dark Edwardian standing collar strongly readable. Add at most one simple cobalt laboratory vial low by her shoulder, no exaggerated green glow, no white modern lab coat, no necklaces, no radioactive icons.

#### 艾米·诺特

Emmy Noether in her forties, original stylized avatar based on historical portrait features. Round full face and broad intelligent smile, asymmetrical tightly swept back dark textured hair gathered into a tidy high braided mass, distinctive tiny perfectly round dark-rimmed spectacles that still leave eyes clearly visible, warm eyebrows. Dark plum hallmarked early-20th-century patterned blouse with a structural folded neckline. A clean paired arc of muted gold embroidery on the collar is a small intentional homage to symmetry; no floating formula. Distinguish her joyful expression, round glasses and mass of hair from Marie Curie's high collar and narrow concentrated expression.

#### 卡罗琳·赫歇尔

Caroline Herschel as an older woman, original interpretation of historical likeness. Small angular mature face, keen dark inward gaze and subtly lined cheeks. Her strongly recognizable silhouette is an off-white late-Georgian cap with a tall gathered crown, one wide crisp fan of finely pleated lace around the face, and one tied soft ribbon, grey hair peeking below. Dark ink-green period dress, collar closes simply, holds a folded astronomer's observation sheet with one single ink comet-tail gesture tucked closely at a shoulder, tiny and no readable writing. No glamour, pastoral scene or night sky.

#### 本杰明·班纳克

Benjamin Banneker, 18th-century African American almanac maker and astronomer, explicitly imaginative likeness because no reliable contemporary likeness is established. Thoughtful elderly Black man with deep umber skin, high broad forehead, clean shaven weathered cheeks, close-cropped silver coils forming a distinct pale crescent along the sides and ample forehead showing, attentive direct eyes. Brown period wool coat with ivory folded cravat. A small dark wine-bound almanac with a clear crescent eclipse and squared corners peeks at the lower shoulder, no legible text. No modern collar, large wig, hat, or resemblance to another named person.

#### 何塞·安东尼奥·德·阿尔萨特

José Antonio de Alzate y Ramírez, eighteenth-century New Spain Mexican cleric and naturalist, original likeness shaped by historic depictions: clean-shaven oval face, curved deep eyebrows, distinctive round direct stare and stronger lower nose, dark slicked-back side locks with natural charcoal graying. A sober dark forest-black clerical coat, tall soft folded white neck tabs. A rolled nature observation notebook and one small surveying wooden caliper are suggested as one attached silhouette at a shoulder, no writing. No powdered white wig, monk's cowl, crown or lavish religious ornament.

#### 始祖鸟

Archaeopteryx, accurate Late Jurassic stem-bird silhouette read from a close three-quarter view. Small reptile-like avialan head perched high on a slim neck, narrow softly open toothed jaws with tiny teeth and no modern eagle beak; one large layered scalloped wing, with THREE clawed finger tips visibly distinct at the bend. A long thin bony tail with paired narrow feathers sweeps clearly out toward the lower side as a second small cue, not a modern bird's fan tail. Matte charcoal and ash feathers, a subdued muted rust color at shoulder; keep the reptilian head and one wing dominant. No legs necessary, no four-winged Microraptor, no peacock or pterosaur.

#### 真猛犸象

Woolly mammoth Mammuthus primigenius head and short shaggy shoulders, facing forward with a tiny turn. Unmistakable two very long ivory tusks originate at the corners of the upper mouth, curl broadly out and up and inward like paired parentheses, tips always in frame. Thick chestnut and darker russet wool with a striking domed high shaggy crown and fringe. Anatomically small furred ears tucked near sides, single muscular trunk descending between the tusks with a subtle curved tip; gentle alert eyes. No large fan ears, no short straight tusks, no horns growing from head, no ground or snowy background.

#### 三叶虫

One living trilobite, use a Phacops-like form with two visible bulbous faceted eyes, broad rounded crescent head shield, small tapering semicircular tail shield, repeated distinct articulated thorax segments, and above all THREE longitudinal lobes: one prominent dark continuous central axial ridge rising from the glabella, and two symmetrical rounded side pleural fields. Center the whole short oval body in an elevated near dorsal front three-quarter view, head toward upper third, natural bronze umber and deep plum armored shading, reveals real form. No lobster claws, beetle legs, antennae, isopod shell, rock, fossil slab or arena stand. Angular ridges reflect light broadly for small scale clarity.

#### 麒麟

Chinese qilin, original auspicious guardian based on traditional Chinese decorative descriptions. Make a dignified iconic compact dragon-deer face with one strong central jade horn plus small deer ears, tapered deer body, dense muted jade fish scales, warm ivory eyebrows, short curled wispy lion-like mane and exactly two visible NEAR FORELEGS ENDING IN DISTINCT CLOVEN HOOVES tucked just below the head, no claws. A hint of the curving lion-like tail may fit low. Express compassion and quiet authority, not rage. A small burnt gold accent in mane, curved blunt muzzle. Keep a cervid structure, no wing, no long serpentine body, no Chinese dragon or European unicorn horse.

#### 西摩格

Persian Simurgh, an original serene guardian bird interpretation in the Shahnameh tradition. Large rounded avian head with small hooked beak, wise old amber eyes, majestic crest of three sweeping broad copper-edged feathers. An indigo/lapis chest and long peacock-like upper tail plumes curl upward alongside one side behind a compact spread shoulder, with only a few strong gold and turquoise eye-like ocelli rendered as feather markings. Feather planes overlap in elegant broad curves inspired by Persian miniature silhouette, with soft three-dimensional finish. No flames, firebird or phoenix crown; unlike Archaeopteryx this is a magnificent fully avian mythic raptor with broad beak and ornamental feather plumes.

#### 羽蛇

One Mesoamerican Feathered Serpent, original respectful interpretation with no human figure. Compact alert snake head with a broad angular almost carved snout and a small partly open mouth, obsidian dark eyes. A bold continuous fan of emerald, blue-green and muted ochre feathers grows around the eyes, forehead, back of head and along the neck. A tight, limbless S-curve of one scaly serpent neck and body curls beneath the head; no pointy horns, dragon whiskers, hands, feet, fanged grimace, wings or European dragon features. Broad stylized feather shapes clear even at icon size. Use archaeological motifs as anatomy cues, do not reproduce a specific sculpture.


### 特斯拉与毕加索的共同提示词

Use case: stylized-concept. Create exactly ONE new square avatar, head and shoulders, for the Nodal Studio Agents collection. The first input is a contact sheet of existing avatars; it defines the shared art direction. The second input is a close style and size reference. Draw one original historical character matching this exact visual family, with no replication of any existing character. Read the references closely: centered eye-level straight-on pose, both eyes at about 54% from top, composed studio gaze, sculptural hair shape, fairly true adult facial proportions, face width about 43% of tile, shoulders enter around 80% and crop flush at bottom, hair silhouette starts about 7% from top. Clean restrained high-end matte 3D art direction, softly modeled skin with subtle broad form and a fine handmade finish, ordinary low-contrast neutral upper-front studio light, restrained color and costume detail, one playful exaggerated design feature. The face should read at 36px as part of the supplied set. A stylized sculpted person with expressive character, no photographic likeness texture, no animation-movie eyes, painterly strokes, harsh shadows, colored rim light, fantasy symbols, props, vignette or UI. Preserve genuine pixel alpha all the way around the silhouette, including flyaways, no painted background or shadows outside the silhouette, no white/gray field or checkerboard, no sticker border. This single figure reaches the bottom edge like the original tiles; keep both ears and entire crown within frame. The empty space behind the subject represents a separate soft pastel color that the app will set independently.

### 特斯拉

Subject: adult Nikola Tesla, clean historical recognizability through his elongated lean face, gracefully angular prominent nose, narrow calm dark eyes and thin unmistakable dark moustache with slightly winged tips. Introduce one airy exaggerated sculptural hair gesture: the left-to-right swept deep cool-black side part rises into a single broad aerodynamic folded crest shaped like an elegant wave, continuous realistic hair sculpture of the same kind as the geometric Nordic reference, no physical lightning or accessories. Reserved, intensely focused expression. Late-19th-century neatly cut near-black charcoal wool jacket, clean ivory stand collar and tiny dark tie. Cool dark hair, warm skin, neutral studio lighting. The application will place him over a flat soft blue-green pastel, #9FC4C6. Keep the face naturally sized and the pose sober.

### 毕加索

Subject: older Spanish painter Pablo Picasso, recognizable broad bald dome, dark deeply intent close-lidded eyes, wide expressive black eyebrows and sturdy nose, olive skin, short close silver hair above his ears, clean shaven. Give him one playful sculptural feature: the bald rounded head is modestly exaggerated into an elegant broad and smooth dome with asymmetric eyebrows; no oversized eyes. Commanding but quietly amused, head straight. Plain dark navy artist's jacket over a classic cream-and-navy horizontal Breton crew-neck, with stripes legible only at the small chest area. Soft front lighting gives the same measured material softness as the studio avatars. The application will place him over a flat cool lilac pastel, #CBB7D3. Keep the face naturally sized and the pose sober.

### 原有 12 张去底

Use case: background-extraction. Remove only the colored studio backdrop from this exact square Nodal Studio Agent avatar, and output true PNG transparency. Treat this as a precise foreground isolation of the supplied image, not a re-creation. All foreground pixels should look identical: same person's face, eyes, expression, skin coloration, lighting, texture, hair, clothing, camera location, exact existing scale and coordinates. Preserve every distinct contour, flyaway, hair ornament, glasses and shoulder. Cut out any original backdrop visible in the holes of elaborate hair rings and the gap between hair ornaments, while retaining the background viewed through the subject's body nowhere. Keep shoulders and clothing flush to the original bottom crop. Keep the square aspect ratio and image contents pixel-aligned to the reference across all edges. Return one square image. Output real alpha, with transparent corners and clean antialiased edges. No checkerboard, new background, vignette, borders, color adjustments, tilt, smoothing, restyling, re-centering, rescaling, or added detail.
