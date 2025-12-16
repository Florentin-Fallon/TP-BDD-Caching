# Rapport TP

## 1. Schéma d'architecture

```
        ┌────────────┐
        │    API     │ (Node.js/Express - port 3000)
        └─────┬──────┘
              │
        ┌─────▼──────┐
        │  HAProxy   │ (port 5439)
        └───┬─────┬──┘
            │     │
   ┌────────▼─┐ ┌─▼────────┐
   │ DB Primary│ │ DB Replica│
   │ (port 5432)│ │ (port 5433)│
   └───────────┘ └───────────┘

        ┌────────────┐
        │   Redis    │ (port 6379)
        └────────────┘
```

**Flux de données :**

- **Écritures** : API → HAProxy (5439) → Primary (5432)
- **Lectures** : API → Replica (5433) directement
- **Cache** : API ↔ Redis (6379) - pattern cache-aside

---

## 2. Stratégie de lecture/écriture

### Écritures (Writes)

- **Destination** : PostgreSQL Primary via HAProxy
- **Port** : 5439 (HAProxy) qui route vers 5432 (Primary)
- **Endpoints concernés** : `PUT /products/:id`, `POST /products`
- **Justification** :
  - Les écritures doivent aller sur le primary pour garantir la cohérence
  - HAProxy permet de changer de primary sans modifier le code de l'API

### Lectures

- **Destination** : PostgreSQL Replica directement
- **Port** : 5433 (Replica)
- **Endpoints concernés** : `GET /products/:id`, `GET /products`
- **Justification** :
  - Déscharge le primary des requêtes de lecture
  - Améliore les performances globales
  - **Fallback automatique** : Si la replica est indisponible, bascule vers le primary

### Gestion des pannes

- **Panne de la replica** : Fallback automatique vers le primary pour les lectures
- **Panne du primary** : Les écritures échouent (nécessite un failover manuel)

---

## 3. Stratégie de cache

### Pattern : Cache-Aside (Lazy Loading)

**Implémentation pour `GET /products/:id` :**

1. **Vérification du cache Redis**

   - Clé : `product:{id}` (ex: `product:1`)
   - Si **HIT** → retourner directement depuis Redis

2. **Cache MISS → Lecture depuis la base**

   - Lire depuis la Replica (ou Primary en fallback)
   - Si produit trouvé → mettre en cache dans Redis
   - TTL : **60 secondes**

3. **Invalidation du cache**
   - Lors d'un `PUT /products/:id` :
     - Mise à jour sur le Primary
     - Suppression de la clé Redis correspondante (`DEL product:{id}`)

### Choix du TTL (60 secondes)

**Justification :**

- **30-60s** : Données très dynamiques, nécessitent une fraîcheur maximale
- **60-120s** : Bon compromis entre performance et cohérence
- **Choix : 60s** :
  - Réduit la charge sur la base de données
  - Limite le risque de données obsolètes
  - Adapté pour un catalogue de produits avec mises à jour modérées

### Gestion de la panne Redis

- **Résilience** : L'API continue de fonctionner sans cache
- **Détection** : Variable `redisConnected` pour éviter les tentatives répétées
- **Comportement** : Bypass du cache, lecture directe depuis la base

---

## 4. Mesures avant/après cache

### Sans cache

- **Latence** : ~10-50ms par requête
- **Charge DB** : 100% des lectures sur la Replica
- **Débit** : Limité par les performances de PostgreSQL

### Avec cache Redis

- **Latence** : ~1-5ms pour les cache HIT (amélioration de 80-90%)
- **Charge DB** : Réduite significativement (seulement les cache MISS)
- **Débit** : Amélioration importante grâce à Redis en mémoire

### Observations

- **Cache HIT rate** : Dépend de la fréquence d'accès et du TTL
- **Cohérence** : Risque de lire des données obsolètes pendant le TTL (60s)
- **Latence de réplication** : Peut causer des incohérences temporaires après une mise à jour

---

## 5. Retour sur la haute disponibilité

### Différence : Réplication ≠ Haute Disponibilité

**Réplication :**

- Permet de distribuer la charge de lecture
- Améliore les performances
- **Ne garantit pas la continuité de service** en cas de panne du primary

**Haute Disponibilité :**

- Garantit la continuité de service
- Failover automatique ou manuel
- Redondance complète

## Test réalisé (Partie F)

1. **Arrêt du primary** → Les écritures échouent
2. **Promotion de la replica** → `pg_ctl promote`
3. **Bascule HAProxy** → Modification de `haproxy.cfg` pour pointer vers la nouvelle primary
4. **Résultat** : Le service refonctionne **sans modification du code API**

## Ce qui est manuel vs automatique

**Manuel (dans ce TP) :**

- Détection de la panne du primary
- Promotion de la replica
- Modification de la configuration HAProxy
- Redémarrage de HAProxy

**Automatique (dans ce TP) :**

- Fallback lecture Replica → Primary
- Gestion de la panne Redis (bypass du cache)
- Réplication des données (streaming replication)

## Améliorations possibles en production

1. **Failover automatique** :

   - Utiliser **Patroni** ou **repmgr** pour la détection et promotion automatique
   - Configuration HAProxy avec health checks et bascule automatique

2. **Haute disponibilité Redis** :

   - **Redis Sentinel** pour le failover automatique
   - **Redis Cluster** pour la répartition

3. **Monitoring** :

   - Alertes sur les pannes
   - Métriques de performance (latence, cache hit rate)
   - Surveillance de la réplication (lag)

4. **Anti cache-stampede** :

   - Mutex/locks pour éviter les requêtes multiples simultanées
   - Probabilistic early expiration

5. **Cohérence renforcée** :
   - Cache invalidation plus agressive
   - Write-through cache pour les mises à jour critiques

---

# Conclusion

Ce TP m'a permis de tester de nouvelle chose et de comprendre :

- La différence entre **réplication** et **haute disponibilité**
- L'importance du **routage lecture/écriture** dans une architecture
- Les avantages et limites du **cache Redis**
- La nécessité d'un **failover planifié** pour garantir la continuité de service

L'architecture mise en place est fonctionnelle mais nécessiterait des améliorations.
