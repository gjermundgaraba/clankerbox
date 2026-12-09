#!/usr/bin/env bash
set -euo pipefail

out=${CLANKERBOX_KIND:-${TMPDIR:-/tmp}/clankerbox-kind}
cluster=clankerbox
kind_version=v0.33.0
kind_sha256=aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d
node=kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5
kubectl_version=v1.37.3
kubectl_sha256=9a1b55af2795b25dd288dbef62387db9b5530087ab918d28c6ad067f2e3cb07c
version=v1.0.12
snapshotter=v8.7.0
hostpath=v1.19.0
namespace=clankerbox
context=kind-$cluster

bin=$out/bin
mkdir -p "$bin"
PATH=$bin:$PATH

fetch() {
  if ! echo "$2  $bin/$1" | sha256sum -c --status 2>/dev/null; then
    curl -fsSLo "$bin/$1" "$3"
    echo "$2  $bin/$1" | sha256sum -c --quiet
    chmod +x "$bin/$1"
  fi
}
fetch kind "$kind_sha256" "https://github.com/kubernetes-sigs/kind/releases/download/$kind_version/kind-linux-amd64"
fetch kubectl "$kubectl_sha256" "https://dl.k8s.io/release/$kubectl_version/bin/linux/amd64/kubectl"

if ! kind get clusters | grep -qx "$cluster"; then
  kind create cluster --name "$cluster" --image "$node" --wait 120s
fi

vendor="$(dirname "${BASH_SOURCE[0]}")/vendor"

# kind's own local-path provisioner takes no snapshots, so the cluster also runs the CSI host-path
# driver, whose class snapshots: https://github.com/kubernetes-csi/csi-driver-host-path
kubectl --context "$context" apply -k "$vendor/external-snapshotter-$snapshotter/crd"
kubectl --context "$context" apply -k "$vendor/external-snapshotter-$snapshotter/snapshot-controller"
kubectl --context "$context" -n kube-system rollout status deploy/snapshot-controller --timeout=180s

hostpaths="$vendor/csi-driver-host-path-$hostpath/hostpath"
image_tag() { sed -n "s|^ *image: .*/$1:||p" "$hostpaths/csi-hostpath-plugin.yaml"; }
apply_hostpath_like_upstream_deploy() {
  for rbac in \
    "external-provisioner-$(image_tag csi-provisioner)/rbac.yaml" \
    "external-attacher-$(image_tag csi-attacher)/rbac.yaml" \
    "external-snapshotter-$(image_tag csi-snapshotter)/csi-snapshotter/rbac-csi-snapshotter.yaml" \
    "external-resizer-$(image_tag csi-resizer)/rbac.yaml"; do
    kubectl --context "$context" apply -f "$vendor/$rbac"
  done
  kubectl --context "$context" apply -f "$hostpaths"
}
apply_hostpath_like_upstream_deploy
driver=app.kubernetes.io/instance=hostpath.csi.k8s.io
sets=$(kubectl --context "$context" get statefulsets -l "$driver" -o name)
test -n "$sets"
for set in $sets; do
  kubectl --context "$context" rollout status "$set" --timeout=300s ||
    { kubectl --context "$context" describe pods -l "$driver"; exit 1; }
done

kubectl --context "$context" apply -f - <<EOF
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: {name: csi-hostpath-sc}
provisioner: hostpath.csi.k8s.io
reclaimPolicy: Delete
volumeBindingMode: Immediate
allowVolumeExpansion: true
---
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshotClass
metadata:
  name: csi-hostpath-snapclass
  annotations: {snapshot.storage.kubernetes.io/is-default-class: "true"}
deletionPolicy: Delete
driver: hostpath.csi.k8s.io
EOF
printf '%s' csi-hostpath-sc >"$out/storage-class"

kubectl --context "$context" apply --server-side -f "$vendor/agent-sandbox-$version/sandbox.yaml"
kubectl --context "$context" -n agent-sandbox-system rollout status deploy/agent-sandbox-controller --timeout=180s

kubectl --context "$context" apply -f - <<EOF
apiVersion: v1
kind: Namespace
metadata: {name: $namespace}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: clankerbox-host, namespace: $namespace}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: clankerbox-tester, namespace: $namespace}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: clankerbox-host, namespace: $namespace}
rules:
  - apiGroups: [agents.x-k8s.io]
    resources: [sandboxes]
    verbs: [get, list, create, patch, delete]
  - apiGroups: [""]
    resources: [persistentvolumeclaims]
    verbs: [get, list, create, patch, delete]
  - apiGroups: [""]
    resources: [pods]
    verbs: [get, list, create, delete]
  - apiGroups: [snapshot.storage.k8s.io]
    resources: [volumesnapshots]
    verbs: [get, list, create, delete]
  - apiGroups: [""]
    resources: [pods/exec, pods/portforward]
    verbs: [get, create]
  - apiGroups: [""]
    resources: [resourcequotas]
    verbs: [list]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: clankerbox-guests, namespace: $namespace}
spec:
  podSelector: {matchExpressions: [{key: cbx-host, operator: Exists}]}
  policyTypes: [Ingress, Egress]
  egress:
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except: [10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16]
    - to:
        - namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: kube-system}}
          podSelector: {matchLabels: {k8s-app: kube-dns}}
      ports: [{protocol: UDP, port: 53}, {protocol: TCP, port: 53}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: clankerbox-host, namespace: $namespace}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: clankerbox-host}
subjects: [{kind: ServiceAccount, name: clankerbox-host, namespace: $namespace}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: clankerbox-tester, namespace: $namespace}
rules: [{apiGroups: ["*"], resources: ["*"], verbs: ["*"]}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: clankerbox-tester, namespace: $namespace}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: clankerbox-tester}
subjects: [{kind: ServiceAccount, name: clankerbox-tester, namespace: $namespace}]
EOF

kubectl --context "$context" config view --raw --minify -o jsonpath='{.clusters[0].cluster.server}' >"$out/api"
kubectl --context "$context" config view --raw --minify -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' |
  base64 -d >"$out/ca.crt"
(umask 077 &&
  kubectl --context "$context" -n "$namespace" create token clankerbox-host --duration=24h >"$out/host-token" &&
  kubectl --context "$context" -n "$namespace" create token clankerbox-tester --duration=24h >"$out/tester-token")
printf '%s' "$namespace" >"$out/namespace"

export CLANKERBOX_KIND=$out
"$@"
