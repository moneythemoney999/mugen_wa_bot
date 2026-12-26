/* Cette commande necessite wa-sticker-formatter, sharp, node-webpmux et ffmpeg pour fonctionner.
Pensez a executer le fichier "../installation.sh" si vous utilisez Termux sans distribution Linux complete,
ou installez les dependances avec "npm install". */

// Imports
import {
	downloadContentFromMessage,
	downloadMediaMessage,
	generateWAMessageFromContent,
	jidNormalizedUser,
	prepareWAMessageMedia,
	proto
} from "@whiskeysockets/baileys";
import { spawn } from 'child_process';
import crypto from 'crypto';
import { promises as fs } from 'fs';
import fetch from 'node-fetch';
import webpmux from 'node-webpmux';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { fileURLToPath } from 'url';
import { Sticker, StickerTypes } from 'wa-sticker-formatter';
import { traduire } from '../outils/langue.js';

// Constantes globales
const nom_fichier_actuel = fileURLToPath(import.meta.url);
const nom_dossier_actuel = path.dirname(nom_fichier_actuel);
const symbole_champs_patches = Symbol.for('wa-sticker-formatter.patched-fields');
const duree_max_audio = 10;
const frequence_pcm_onde = 8000;
const nombre_barres_onde = 64;
const delai_expiration_demande = 5 * 60 * 1000;

// Stockage temporaire des demandes de piste audio en attente de reponse
const demandes_audio_en_attente = new Map();

function obtenir_chemin_audio_sticker(nom_session, id_message) {
	const id_nettoye = String(id_message || '').replace(/[^a-zA-Z0-9_-]/g, '_');
	return path.join(nom_dossier_actuel, '..', 'memoires', 'memoires_commandes', 'sticker', nom_session, `${id_nettoye}.ogg`);
}

async function sauvegarder_audio_sticker_disque(nom_session, id_message, tampon_audio) {
	if (!nom_session || !id_message || !tampon_audio) return;
	try {
		const chemin_fichier = obtenir_chemin_audio_sticker(nom_session, id_message);
		await fs.mkdir(path.dirname(chemin_fichier), { recursive: true });
		await fs.writeFile(chemin_fichier, tampon_audio);
	} catch (erreur) {
		console.error(`[(sticker), "${nom_session}"] Erreur lors de la sauvegarde de l'audio sur disque:`, erreur);
	}
}

async function lire_audio_sticker_disque(nom_session, id_message) {
	if (!nom_session || !id_message) return null;
	try {
		const chemin_fichier = obtenir_chemin_audio_sticker(nom_session, id_message);
		return await fs.readFile(chemin_fichier);
	} catch {
		return null;
	}
}

//Correctif Protobuf pour les stickers audio (champ 134 et champ 26)

function lire_varint(tampon, position) {
	let valeur = 0;
	let decalage = 0;
	for (;;) {
		if (position >= tampon.length) {
			throw new RangeError('Varint protobuf tronque');
		}
		const octet = tampon[position++];
		valeur += (octet & 0x7f) * 2 ** decalage;
		if (octet < 0x80) return [valeur, position];
		decalage += 7;
		if (decalage > 63) {
			throw new RangeError('Varint protobuf invalide');
		}
	}
}

function trouver_champ_protobuf(tampon, debut, fin, numero_champ) {
	let trouve;
	let position = debut;
	while (position < fin) {
		const [etiquette, apres_etiquette] = lire_varint(tampon, position);
		position = apres_etiquette;
		const type_fil = etiquette % 8;
		if (type_fil === 0) {
			position = lire_varint(tampon, position)[1];
		} else if (type_fil === 1) {
			position += 8;
		} else if (type_fil === 5) {
			position += 4;
		} else if (type_fil === 2) {
			const [longueur, apres_longueur] = lire_varint(tampon, position);
			position = apres_longueur + longueur;
			if (Math.floor(etiquette / 8) === numero_champ) {
				trouve = tampon.subarray(apres_longueur, position);
			}
		} else {
			return undefined;
		}
	}
	return position === fin ? trouve : undefined;
}

function ajouter_champ_protobuf(classe_externe, nom_champ, numero_champ, classe_interne) {
	const deja_patches = (classe_externe[symbole_champs_patches] ??= new Set());
	if (deja_patches.has(nom_champ) || nom_champ in classe_externe.prototype) return;
	deja_patches.add(nom_champ);
	Object.defineProperty(classe_externe.prototype, nom_champ, {
		value: null,
		writable: true,
		configurable: true
	});

	const { encode, decode, fromObject, toObject } = classe_externe;
	const etiquette = numero_champ * 8 + 2;

	classe_externe.encode = function (message, ecrivain) {
		const sortie = encode.call(this, message, ecrivain);
		const valeur = message?.[nom_champ];
		if (valeur != null) {
			classe_interne.encode(valeur, sortie.uint32(etiquette).fork()).ldelim();
		}
		return sortie;
	};

	classe_externe.decode = function (lecteur, longueur, fin_groupe) {
		const est_tableau_octets = lecteur instanceof Uint8Array;
		const tampon = est_tableau_octets ? lecteur : lecteur.buf;
		const debut = est_tableau_octets ? 0 : lecteur.pos;
		const fin = longueur === undefined ? (est_tableau_octets ? lecteur.length : lecteur.len) : debut + longueur;
		const message = decode.call(this, lecteur, longueur, fin_groupe);
		if (fin_groupe === undefined) {
			const valeur = trouver_champ_protobuf(tampon, debut, fin, numero_champ);
			if (valeur) {
				message[nom_champ] = classe_interne.decode(valeur);
			}
		}
		return message;
	};

	classe_externe.fromObject = function (objet) {
		const message = fromObject.call(this, objet);
		const valeur = objet?.[nom_champ];
		if (message !== objet && valeur != null) {
			message[nom_champ] = classe_interne.fromObject(valeur);
		}
		return message;
	};

	classe_externe.toObject = function (message, options) {
		const objet = toObject.call(this, message, options);
		const valeur = message?.[nom_champ];
		if (valeur != null) {
			objet[nom_champ] = classe_interne.toObject(valeur, options);
		}
		return objet;
	};
}

export function appliquer_correctif_proto_baileys(objet_proto = proto) {
	const ClasseMessage = objet_proto?.Message;
	if (!ClasseMessage?.StickerMessage || !ClasseMessage?.AudioMessage || !ClasseMessage?.FutureProofMessage) {
		return;
	}
	ajouter_champ_protobuf(ClasseMessage.StickerMessage, 'audioMessage', 26, ClasseMessage.AudioMessage);
	ajouter_champ_protobuf(ClasseMessage, 'audioStickerMessage', 134, ClasseMessage.FutureProofMessage);
}

// Application immediate du correctif au chargement du module
appliquer_correctif_proto_baileys(proto);

//Utilitaires FFmpeg, audio et media

async function executer_ffmpeg(arguments_ffmpeg) {
	const binaire = process.env.FFMPEG_PATH || 'ffmpeg';
	await new Promise((resolve, reject) => {
		const processus = spawn(binaire, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...arguments_ffmpeg], {
			stdio: ['ignore', 'ignore', 'pipe'],
			windowsHide: true
		});
		let sortie_erreur = '';
		processus.stderr.setEncoding('utf8').on('data', (morceau) => {
			sortie_erreur = (sortie_erreur + morceau).slice(-4000);
		});
		processus.on('error', (erreur) => {
			reject(erreur);
		});
		processus.on('close', (code) => {
			if (code === 0) return resolve();
			const erreur = new Error(`FFmpeg a echoue (code ${code}): ${sortie_erreur.trim()}`);
			erreur.stderr = sortie_erreur;
			reject(erreur);
		});
	});
}

function calculer_onde_audio(echantillons) {
	const taille_bloc = Math.floor(echantillons.length / nombre_barres_onde);
	const barres = new Float64Array(nombre_barres_onde);
	if (taille_bloc === 0) return new Uint8Array(nombre_barres_onde);
	for (let indice_barre = 0; indice_barre < nombre_barres_onde; indice_barre++) {
		let somme = 0;
		for (let i = indice_barre * taille_bloc; i < (indice_barre + 1) * taille_bloc; i++) {
			somme += Math.abs(echantillons[i]);
		}
		barres[indice_barre] = somme / taille_bloc;
	}
	const maximum = Math.max(...barres);
	return Uint8Array.from(barres, (valeur) => (maximum > 0 ? Math.floor((100 * valeur) / maximum) : 0));
}

/**
 * Extrait et encode la piste audio d'un tampon media au format Ogg Opus (mono, 48 kHz)
 * compatible avec les stickers audio WhatsApp.
 */
async function encoder_audio_pour_sticker(tampon_source, duree_max = duree_max_audio) {
	const dossier_temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mugen-sticker-audio-'));
	try {
		const fichier_entree = path.join(dossier_temp, 'entree');
		const fichier_ogg = path.join(dossier_temp, 'audio.ogg');
		const fichier_pcm = path.join(dossier_temp, 'audio.pcm');
		await fs.writeFile(fichier_entree, tampon_source);

		try {
			await executer_ffmpeg([
				'-t',
				String(duree_max),
				'-i',
				fichier_entree,
				'-map',
				'0:a:0',
				'-map_metadata',
				'-1',
				'-ac',
				'1',
				'-ar',
				'48000',
				'-c:a',
				'libopus',
				'-b:a',
				'32k',
				'-f',
				'ogg',
				fichier_ogg
			]);
		} catch (erreur) {
			if (erreur.stderr && /matches no streams|does not contain any stream/i.test(erreur.stderr)) {
				const erreur_aucun_audio = new Error('AUCUNE_PISTE_AUDIO');
				erreur_aucun_audio.code = 'AUCUNE_PISTE_AUDIO';
				throw erreur_aucun_audio;
			}
			throw erreur;
		}

		await executer_ffmpeg([
			'-i',
			fichier_ogg,
			'-ac',
			'1',
			'-ar',
			String(frequence_pcm_onde),
			'-f',
			's16le',
			fichier_pcm
		]);

		const brut = await fs.readFile(fichier_pcm);
		const echantillons = new Int16Array(new Uint8Array(brut).buffer, 0, Math.floor(brut.length / 2));
		if (echantillons.length === 0) {
			const erreur_aucun_audio = new Error('AUCUNE_PISTE_AUDIO');
			erreur_aucun_audio.code = 'AUCUNE_PISTE_AUDIO';
			throw erreur_aucun_audio;
		}

		return {
			donnees: await fs.readFile(fichier_ogg),
			secondes: Math.max(1, Math.round(echantillons.length / frequence_pcm_onde)),
			onde: calculer_onde_audio(echantillons)
		};
	} finally {
		await fs.rm(dossier_temp, { recursive: true, force: true });
	}
}

function construire_exif_whatsapp(nom_pack, nom_auteur, identifiant_sticker) {
	const metadonnees = {
		'sticker-pack-id': identifiant_sticker,
		'sticker-pack-name': nom_pack,
		'sticker-pack-publisher': nom_auteur,
		emojis: ['♾️']
	};
	const entete_tiff = Buffer.from([
		0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00,
		0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00
	]);
	const json = Buffer.from(JSON.stringify(metadonnees), 'utf-8');
	entete_tiff.writeUInt32LE(json.length, 14);
	return Buffer.concat([entete_tiff, json]);
}

async function injecter_exif_webp(tampon_webp, nom_pack, nom_auteur, identifiant_sticker) {
	const image_webp = new webpmux.Image();
	await image_webp.load(tampon_webp);
	image_webp.exif = construire_exif_whatsapp(nom_pack, nom_auteur, identifiant_sticker);
	return await image_webp.save(null);
}

/**
 * Convertit une image fixe (ou un sticker statique) en sticker WebP anime 512x512
 * afin qu'il puisse etre accepte par WhatsApp comme sticker audio.
 */
async function convertir_image_en_webp_anime(tampon_image, qualite, nom_pack, nom_auteur, identifiant_sticker) {
	const dossier_temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mugen-sticker-anime-'));
	try {
		const tampon_png = await sharp(tampon_image)
			.resize(512, 512, {
				fit: 'contain',
				background: { r: 0, g: 0, b: 0, alpha: 0 }
			})
			.png()
			.toBuffer();

		const fichier_png = path.join(dossier_temp, 'image.png');
		const fichier_webp = path.join(dossier_temp, 'sortie.webp');
		await fs.writeFile(fichier_png, tampon_png);

		await executer_ffmpeg([
			'-loop', '1',
			'-i', fichier_png,
			'-t', '2',
			'-r', '10',
			'-c:v', 'libwebp',
			'-lossless', '0',
			'-q:v', String(qualite),
			'-loop', '0',
			'-preset', 'default',
			'-an',
			fichier_webp
		]);

		const webp_brut = await fs.readFile(fichier_webp);
		const webp_avec_exif = await injecter_exif_webp(webp_brut, nom_pack, nom_auteur, identifiant_sticker);
		return {
			sticker: webp_avec_exif,
			isAnimated: true,
			width: 512,
			height: 512
		};
	} finally {
		await fs.rm(dossier_temp, { recursive: true, force: true });
	}
}

async function telecharger_flux_en_tampon(flux) {
	const morceaux = [];
	for await (const morceau of flux) {
		morceaux.push(morceau);
	}
	return Buffer.concat(morceaux);
}

function desenvelopper_contenu_message(contenu) {
	let courant = contenu;
	while (courant) {
		if (courant.ephemeralMessage?.message) {
			courant = courant.ephemeralMessage.message;
		} else if (courant.viewOnceMessage?.message) {
			courant = courant.viewOnceMessage.message;
		} else if (courant.viewOnceMessageV2?.message) {
			courant = courant.viewOnceMessageV2.message;
		} else if (courant.documentWithCaptionMessage?.message) {
			courant = courant.documentWithCaptionMessage.message;
		} else {
			break;
		}
	}
	return courant;
}

function extraire_contexte_reponse(message) {
	const contenu = desenvelopper_contenu_message(message.message);
	if (!contenu) return null;
	return (
		contenu.extendedTextMessage?.contextInfo ||
		contenu.videoMessage?.contextInfo ||
		contenu.audioMessage?.contextInfo ||
		contenu.documentMessage?.contextInfo ||
		contenu.stickerMessage?.contextInfo ||
		contenu.imageMessage?.contextInfo ||
		null
	);
}

function analyser_arguments_sticker(args) {
	let mode_audio = false;
	let option_audio = null;
	let qualite_personnalisee = null;
	const nom_pack = [];

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg.startsWith('@')) continue;

		if (arg.toLowerCase() === '-song') {
			mode_audio = true;
			const suivant = args[i + 1]?.toLowerCase();
			if (suivant === 'origine' || suivant === 'autre') {
				option_audio = suivant;
				i++;
			}
			continue;
		}

		if (arg.toLowerCase() === '-compresser') {
			const suivant = args[i + 1];
			if (suivant !== undefined && /^\d+(\.\d+)?$/.test(suivant)) {
				qualite_personnalisee = Math.min(100, Math.max(1, Math.round(Number(suivant))));
				i++;
			}
			continue;
		}
		nom_pack.push(arg);
	}

	return {
		mode_audio,
		option_audio,
		qualite_personnalisee,
		nom_du_pack: nom_pack.join(' ') || "Mugen♾️♾️"
	};
}

/**
 * Genere le sticker (anime si necessaire pour l'audio) et l'envoie avec sa piste audio via relayMessage.
 */
async function construire_et_envoyer_sticker_audio({
	connexion,
	nom_session,
	jid,
	message_a_citer,
	tampon_cible,
	est_deja_anime,
	tampon_audio_source,
	nom_du_pack,
	nom_de_auteur,
	qualite_sticker
}) {
	const resultat_audio = await encoder_audio_pour_sticker(tampon_audio_source);
	const identifiant_sticker = crypto.createHash('md5').update(tampon_cible).digest('hex');

	let resultat_sticker;
	if (est_deja_anime) {
		const constructeur_sticker = new Sticker(tampon_cible, {
			pack: nom_du_pack,
			author: nom_de_auteur,
			type: StickerTypes.FULL,
			quality: qualite_sticker,
			id: identifiant_sticker
		});
		resultat_sticker = await constructeur_sticker.toMessage();
		if (!resultat_sticker.isAnimated) {
			resultat_sticker = await convertir_image_en_webp_anime(
				tampon_cible,
				qualite_sticker,
				nom_du_pack,
				nom_de_auteur,
				identifiant_sticker
			);
		}
	} else {
		resultat_sticker = await convertir_image_en_webp_anime(
			tampon_cible,
			qualite_sticker,
			nom_du_pack,
			nom_de_auteur,
			identifiant_sticker
		);
	}

	const options_televersement = { upload: connexion.waUploadToServer };
	const { audioMessage } = await prepareWAMessageMedia(
		{
			audio: resultat_audio.donnees,
			mimetype: 'audio/ogg; codecs=opus',
			ptt: false,
			seconds: resultat_audio.secondes
		},
		options_televersement
	);
	const { stickerMessage } = await prepareWAMessageMedia(
		{
			sticker: resultat_sticker.sticker,
			isAnimated: true,
			width: resultat_sticker.width,
			height: resultat_sticker.height
		},
		options_televersement
	);

	const contenu_final = {
		audioStickerMessage: {
			message: {
				stickerMessage: {
					...stickerMessage,
					audioMessage: {
						...audioMessage,
						waveform: resultat_audio.onde
					}
				}
			}
		}
	};

	const message_genere = generateWAMessageFromContent(jid, contenu_final, {
		userJid: connexion.user.id,
		quoted: message_a_citer
	});
	await connexion.relayMessage(jid, message_genere.message, { messageId: message_genere.key.id });
	await sauvegarder_audio_sticker_disque(nom_session, message_genere.key.id, resultat_audio.donnees);
}

function obtenir_cle_demande(nom_session, jid) {
	return `${nom_session}:${jid}`;
}

async function envoyer_erreur_aucun_audio(connexion, jid, message, trad) {
	const msg_erreur = (await trad('msg.aucune_piste_audio')) || "```Aucune piste audio détecté dans ce message```";
	await connexion.sendMessage(jid, { text: msg_erreur }, { quoted: message });
}

// Logique d'export
export default {
	nom: "sticker",
	description: "Creer des stickers.",
	categorie: "Groupes && Privé",
	infos: `*Transforme des vidéos, photos ou stickers en stickers* _et permet même de personnaliser le nom du pack ou d'y ajouter de l'audio_
> Exemple : \`.sticker Nom de pack\`
> Audio : \`-song origine\` / \`-song autre\`
> Compression : \`.sticker -compresser 50\` (qualité de 1 à 100)

\`\`\` Aussi même à partir de photos de profil.\`\`\`
> °Pour groupe si seule la commande est tapé sans argument ou si l'argument c'est le nom du pack, c'est la profil du groupe qui sera la cible.
> °Si c'est fait en taguant quelqu'un c'est sa profil qui est pris pour cible.`,

	execute: async ({ connexion, message, args, nom_session }) => {
		const jid = message.key.remoteJid;
		const jid_du_bot = connexion.user.id;
		const trad = async (cle, vars = {}) => (await traduire(nom_session, 'commandes', 'sticker', { [cle]: vars }))[cle];

		const { mode_audio, option_audio, qualite_personnalisee, nom_du_pack } = analyser_arguments_sticker(args);
		const nom_de_auteur = "Mugen Bot♾️♾️";

		try {
			// Detection des medias cibles
			const contexte_info = extraire_contexte_reponse(message);
			const message_repondu = desenvelopper_contenu_message(contexte_info?.quotedMessage);
			let tampon_du_cible;
			let tampon_audio_origine = null;
			let est_cible_animee = false;
			let possede_audio_origine = false;

			if (message_repondu) {
				if (message_repondu.audioStickerMessage?.message?.stickerMessage) {
					const sticker_audio = message_repondu.audioStickerMessage.message.stickerMessage;
					const flux_webp = await downloadContentFromMessage(sticker_audio, 'sticker');
					tampon_du_cible = await telecharger_flux_en_tampon(flux_webp);
					est_cible_animee = true;
					if (sticker_audio.audioMessage) {
						const flux_audio = await downloadContentFromMessage(sticker_audio.audioMessage, 'audio');
						tampon_audio_origine = await telecharger_flux_en_tampon(flux_audio);
						possede_audio_origine = true;
					}
				} else if (message_repondu.imageMessage) {
					tampon_du_cible = await downloadMediaMessage({ key: message.key, message: message_repondu }, "buffer", {});
				} else if (message_repondu.videoMessage) {
					tampon_du_cible = await downloadMediaMessage({ key: message.key, message: message_repondu }, "buffer", {});
					est_cible_animee = true;
					tampon_audio_origine = tampon_du_cible;
					possede_audio_origine = true;
				} else if (message_repondu.stickerMessage) {
					tampon_du_cible = await downloadMediaMessage({ key: message.key, message: message_repondu }, "buffer", {});
					est_cible_animee = Boolean(message_repondu.stickerMessage.isAnimated);
					if (message_repondu.stickerMessage.audioMessage) {
						const flux_audio = await downloadContentFromMessage(message_repondu.stickerMessage.audioMessage, 'audio');
						tampon_audio_origine = await telecharger_flux_en_tampon(flux_audio);
						possede_audio_origine = true;
					} else if (contexte_info?.stanzaId) {
						const tampon_disque = await lire_audio_sticker_disque(nom_session, contexte_info.stanzaId);
						if (tampon_disque) {
							est_cible_animee = true;
							tampon_audio_origine = tampon_disque;
							possede_audio_origine = true;
						}
					}
				} else if (message_repondu.documentMessage && (message_repondu.documentMessage.mimetype?.startsWith('image/') || message_repondu.documentMessage.mimetype?.startsWith('video/'))) {
					tampon_du_cible = await downloadMediaMessage({ key: message.key, message: message_repondu }, "buffer", {});
					if (message_repondu.documentMessage.mimetype?.startsWith('video/')) {
						est_cible_animee = true;
						tampon_audio_origine = tampon_du_cible;
						possede_audio_origine = true;
					}
				} else {
					let jid_du_cible = contexte_info.participant;
					const est_moi = message.key.fromMe || jid.endsWith("@newsletter");
					if (jidNormalizedUser(jid_du_cible) === jidNormalizedUser(jid_du_bot) && !est_moi) {
						const pas_ma_profil = await trad('msg.pas_ma_profil') || `Et pourquoi ma profil🫤🫥.`;
						return connexion.sendMessage(jid, { text: pas_ma_profil }, { quoted: message });
					}
					const lien = await connexion.profilePictureUrl(jid_du_cible, "image");
					const reponse = await fetch(lien);
					tampon_du_cible = Buffer.from(await reponse.arrayBuffer());
				}
			} else if (contexte_info?.mentionedJid?.length > 0) {
				const jid_du_cible = contexte_info.mentionedJid[0];
				const lien = await connexion.profilePictureUrl(jid_du_cible, "image");
				const reponse = await fetch(lien);
				tampon_du_cible = Buffer.from(await reponse.arrayBuffer());
			} else if (message.message?.imageMessage || message.message?.videoMessage || (message.message?.documentMessage && (message.message.documentMessage.mimetype?.startsWith('image/') || message.message.documentMessage.mimetype?.startsWith('video/')))) {
				tampon_du_cible = await downloadMediaMessage(message, "buffer", {});
				if (message.message?.videoMessage || message.message?.documentMessage?.mimetype?.startsWith('video/')) {
					est_cible_animee = true;
					tampon_audio_origine = tampon_du_cible;
					possede_audio_origine = true;
				}
			} else {
				const est_groupe = jid.endsWith("@g.us");
				const jid_du_cible = est_groupe ? jid : (message.key.participant || jid);
				const lien = await connexion.profilePictureUrl(jid_du_cible, "image");
				const reponse = await fetch(lien);
				tampon_du_cible = Buffer.from(await reponse.arrayBuffer());
			}

			if (!tampon_du_cible) {
				const pas_de_media = await trad('msg.pas_de_media') || "```Aucun média trouvé.```";
				return connexion.sendMessage(jid, { text: pas_de_media }, { quoted: message });
			}

			const taille_ko = tampon_du_cible.length / 1024;
			const qualite_sticker = qualite_personnalisee ?? (taille_ko < 100 ? 95 : (taille_ko > 500 ? 70 : 85));

			// Mode sans audio : comportement classique
			if (!mode_audio) {
				const identifiant_sticker = crypto.createHash('md5').update(tampon_du_cible).digest('hex');
				const sticker = new Sticker(tampon_du_cible, {
					pack: nom_du_pack,
					author: nom_de_auteur,
					type: StickerTypes.FULL,
					quality: qualite_sticker,
					id: identifiant_sticker
				});

				await connexion.sendMessage(jid, await sticker.toMessage(), { quoted: message });
				return;
			}

			// Mode avec audio (-song)
			const doit_utiliser_origine = option_audio === 'origine' || (option_audio === null && possede_audio_origine);

			if (doit_utiliser_origine) {
				if (!possede_audio_origine || !tampon_audio_origine) {
					if (message_repondu) {
						console.log(`[(sticker), "${nom_session}"] Diagnostic -song origine sans audio:`, {
							cles_message_repondu: Object.keys(message_repondu),
							a_audio_sticker: Boolean(message_repondu.audioStickerMessage),
							cles_sticker: message_repondu.stickerMessage ? Object.keys(message_repondu.stickerMessage) : null
						});
					}
					await envoyer_erreur_aucun_audio(connexion, jid, message, trad);
					return;
				}
				try {
					await construire_et_envoyer_sticker_audio({
						connexion,
						nom_session,
						jid,
						message_a_citer: message,
						tampon_cible: tampon_du_cible,
						est_deja_anime: est_cible_animee,
						tampon_audio_source: tampon_audio_origine,
						nom_du_pack,
						nom_de_auteur,
						qualite_sticker
					});
				} catch (erreur_audio) {
					if (erreur_audio.code === 'AUCUNE_PISTE_AUDIO') {
						await envoyer_erreur_aucun_audio(connexion, jid, message, trad);
						return;
					}
					throw erreur_audio;
				}
				return;
			}

			// Sinon (-song autre, ou -song sans argument sur image/sticker sans audio) : demander l'audio
			const message_demande = (await trad('msg.demande_audio')) || "Quelle est le song que tu souhaites mettre à ce sticker";
			const message_envoye = await connexion.sendMessage(jid, { text: message_demande }, { quoted: message });

			const expediteur = jidNormalizedUser(message.key.participant || message.key.remoteJid);
			demandes_audio_en_attente.set(obtenir_cle_demande(nom_session, jid), {
				id_message_question: message_envoye?.key?.id,
				expediteur,
				de_moi: Boolean(message.key.fromMe),
				tampon_cible: tampon_du_cible,
				est_cible_animee,
				nom_du_pack,
				nom_de_auteur,
				qualite_sticker,
				horodatage: Date.now()
			});
		} catch (erreur) {
			console.error(`[(sticker), "${nom_session}"] Erreur:`, erreur);
			const erreur_creation = await trad('msg.erreur_creation') || "_La création du sticker a échoué. Une erreur s'est produite._";
			await connexion.sendMessage(jid, { text: erreur_creation }, { quoted: message });
		}
	},

	// Gestion de la reponse contenant l'audio a associer au sticker + sauvegarde sur disque des stickers audio recus
	evenements_sans_prefixe: async ({ connexion, message, nom_session }) => {
		const jid = message.key.remoteJid;
		const contenu_brut = desenvelopper_contenu_message(message.message);
		const sticker_audio_recu = contenu_brut?.audioStickerMessage?.message?.stickerMessage || contenu_brut?.stickerMessage;
		if (sticker_audio_recu?.audioMessage && message.key?.id) {
			try {
				const flux_audio = await downloadContentFromMessage(sticker_audio_recu.audioMessage, 'audio');
				const tampon_audio = await telecharger_flux_en_tampon(flux_audio);
				await sauvegarder_audio_sticker_disque(nom_session, message.key.id, tampon_audio);
			} catch (erreur) {
				console.error(`[(sticker), "${nom_session}"] Impossible de sauvegarder l'audio du sticker recu:`, erreur);
			}
		}

		const cle_demande = obtenir_cle_demande(nom_session, jid);
		const demande = demandes_audio_en_attente.get(cle_demande);
		if (!demande) return false;

		if ((Date.now() - demande.horodatage) > delai_expiration_demande) {
			demandes_audio_en_attente.delete(cle_demande);
			return false;
		}

		const contexte_reponse = extraire_contexte_reponse(message);
		if (!contexte_reponse || contexte_reponse.stanzaId !== demande.id_message_question) {
			return false;
		}

		const expediteur_actuel = jidNormalizedUser(message.key.participant || message.key.remoteJid);
		const auteur_autorise = demande.de_moi ? Boolean(message.key.fromMe) : (expediteur_actuel === demande.expediteur);
		if (!auteur_autorise) {
			return false;
		}

		demandes_audio_en_attente.delete(cle_demande);
		const trad = async (cle, vars = {}) => (await traduire(nom_session, 'commandes', 'sticker', { [cle]: vars }))[cle];

		try {
			const contenu = message.message;
			let tampon_audio_source = null;

			if (contenu?.audioMessage || contenu?.videoMessage) {
				tampon_audio_source = await downloadMediaMessage(message, "buffer", {});
			} else if (contenu?.documentMessage && (contenu.documentMessage.mimetype?.startsWith('audio/') || contenu.documentMessage.mimetype?.startsWith('video/'))) {
				tampon_audio_source = await downloadMediaMessage(message, "buffer", {});
			} else if (contenu?.audioStickerMessage?.message?.stickerMessage?.audioMessage) {
				const flux_audio = await downloadContentFromMessage(contenu.audioStickerMessage.message.stickerMessage.audioMessage, 'audio');
				tampon_audio_source = await telecharger_flux_en_tampon(flux_audio);
			} else if (contenu?.stickerMessage?.audioMessage) {
				const flux_audio = await downloadContentFromMessage(contenu.stickerMessage.audioMessage, 'audio');
				tampon_audio_source = await telecharger_flux_en_tampon(flux_audio);
			}

			if (!tampon_audio_source) {
				await envoyer_erreur_aucun_audio(connexion, jid, message, trad);
				return true;
			}

			await construire_et_envoyer_sticker_audio({
				connexion,
				nom_session,
				jid,
				message_a_citer: message,
				tampon_cible: demande.tampon_cible,
				est_deja_anime: demande.est_cible_animee,
				tampon_audio_source,
				nom_du_pack: demande.nom_du_pack,
				nom_de_auteur: demande.nom_de_auteur,
				qualite_sticker: demande.qualite_sticker
			});
		} catch (erreur) {
			if (erreur.code === 'AUCUNE_PISTE_AUDIO') {
				await envoyer_erreur_aucun_audio(connexion, jid, message, trad);
				return true;
			}
			console.error(`[(sticker), "${nom_session}"] Erreur lors de l'ajout de l'audio au sticker:`, erreur);
			const erreur_creation = await trad('msg.erreur_creation') || "_La création du sticker a échoué. Une erreur s'est produite._";
			await connexion.sendMessage(jid, { text: erreur_creation }, { quoted: message });
		}
		return true;
	}
};
