# Support : retrouver les crédits d'un client à partir de son numéro de commande

## Quand utiliser cette procédure

Un client a acheté un pack (3 ou 8 entretiens), puis a réinstallé l'appli ou changé de téléphone, et ne voit plus ses crédits.

Pourquoi ça arrive :
- les crédits sont enregistrés sur le serveur au nom de l'identifiant RevenueCat anonyme (`$RCAnonymousID:…`) ;
- cet identifiant change à chaque nouvelle installation, sauf si Android restaure la sauvegarde de l'appli ;
- « Restaurer mes achats » ne peut pas retrouver un pack déjà consommé (limite de Google Play Billing 8).

Cette procédure déplace à la main le solde restant de l'ancien identifiant vers le nouveau.

Ne s'applique pas à l'abonnement Pro : il se récupère avec le bouton « Restaurer mes achats ». S'il ne revient pas, voir la fin du document.

## Ce qu'il faut demander au client

1. **Le numéro de commande Google Play**, qui commence par `GPA.` (par exemple `GPA.3345-1234-5678-90123`). Il figure dans l'e-mail de reçu de Google et dans Google Play → Profil → Paiements et abonnements → Budget et historique.
2. **L'adresse e-mail du compte Google** utilisé pour l'achat, pour vérifier qu'il s'agit bien de l'acheteur.
3. **L'« ID support »** affiché en bas de l'écran d'achat de l'appli (voir l'étape 3).

## Étape 1 : vérifier la commande dans la Play Console

Play Console → Recruito → **Gestion des commandes** → recherche le numéro `GPA.…`.

Vérifie :
- que la commande existe et que l'e-mail de l'acheteur correspond ;
- le produit : pack 3 ou pack 8 entretiens ;
- l'état : la commande doit être **facturée**. Si elle est **remboursée** ou **annulée**, on ne rend aucun crédit.

## Étape 2 : retrouver l'ancien identifiant dans RevenueCat

1. Tableau de bord RevenueCat → **Customers**.
2. Colle le numéro `GPA.…` dans la recherche. RevenueCat accepte la recherche par numéro de commande.
3. Ouvre la fiche client trouvée et note son **App User ID** : c'est l'**ancien identifiant** (`$RCAnonymousID:…`).
4. Dans l'historique de la fiche, vérifie que l'achat apparaît et qu'il n'est pas suivi d'un remboursement.

## Étape 3 : obtenir le nouvel identifiant

L'appli affiche son identifiant RevenueCat en bas de l'écran d'achat, en petit et en gris : « ID support : $RCAnonymousID:… ».

Demande au client :
1. d'ouvrir Recruito, puis l'écran d'achat (bouton « Acheter des crédits » sur l'écran de configuration, ou en lançant un entretien sans crédit) ;
2. d'appuyer longuement sur la ligne « ID support » pour la sélectionner et la copier ;
3. de te l'envoyer par e-mail. Une capture d'écran convient aussi, mais recopie alors l'identifiant avec soin.

L'identifiant commence en général par `$RCAnonymousID:` suivi de 32 caractères. Vérifie qu'il existe bien dans RevenueCat → **Customers** (recherche par App User ID) et qu'il est **différent** de l'ancien identifiant trouvé à l'étape 2.

Version de l'appli trop ancienne (pas de ligne « ID support ») : demande au client de mettre l'appli à jour depuis le Play Store.

Ne passe pas à l'étape suivante tant que le nouvel identifiant n'est pas certain. Créditer le mauvais identifiant donne des entretiens gratuits à quelqu'un d'autre.

## Étape 4 : lire les soldes dans Upstash

Console Upstash → base Redis de Recruito → **Data Browser** (ou l'onglet **CLI**).

```
GET credits:<ancien identifiant>
GET credits:<nouvel identifiant>
EXISTS rc:refund:<GPA.…>
```

- `credits:<ancien identifiant>` donne le **solde restant** à transférer. On ne transfère que ce qui reste, pas le nombre d'entretiens du pack : le client a pu en utiliser une partie.
- Si le solde restant vaut 0 ou n'existe pas, il n'y a rien à transférer : soit le client a tout utilisé, soit le transfert a déjà été fait.
- Si `EXISTS rc:refund:<GPA.…>` renvoie 1, la commande a été remboursée : on ne transfère rien.

## Étape 5 : déplacer le solde

Dans la CLI Upstash, dans cet ordre :

```
GETDEL credits:<ancien identifiant>
INCRBY credits:<nouvel identifiant> <solde renvoyé par GETDEL>
```

`GETDEL` lit et supprime l'ancien solde en une seule commande : il ne peut donc pas être transféré deux fois.

Vérifie ensuite avec `GET credits:<nouvel identifiant>`. Le client voit son nouveau solde en rouvrant l'écran de configuration de l'entretien.

## Étape 6 : rattacher l'achat au nouvel identifiant dans RevenueCat (recommandé)

Sans cette étape, un éventuel remboursement futur de cette commande serait retiré de l'**ancien** identifiant, qui est à 0. Le client garderait alors ses crédits malgré le remboursement.

Sur l'ancienne fiche client (étape 2) dans RevenueCat, utilise l'action **Transfer** vers le nouvel identifiant.

Le webhook reçoit alors un événement `TRANSFER`. Il l'ignore, car l'événement ne contient pas de produit : aucun crédit n'est ajouté en double.

## Étape 7 : noter l'opération

Tiens un journal de support, par exemple un tableur, avec :
- la date ;
- le numéro `GPA.…` ;
- l'e-mail du client ;
- l'ancien et le nouvel identifiant ;
- le nombre de crédits transférés.

Il permet de refuser une seconde demande pour la même commande.

## Abonnement Pro non restauré

Si « Restaurer mes achats » n'a pas suffi :
1. RevenueCat → **Customers** → recherche le numéro `GPA.…` de l'abonnement.
2. Sur la fiche trouvée, fais **Transfer** vers le nouvel identifiant du client.

Le serveur garde en mémoire une réponse « pas Pro » pendant au plus 2 minutes, puis interroge à nouveau RevenueCat. L'abonnement est donc reconnu dans les 2 minutes qui suivent le transfert.
