IFS=' ' read -r mark seconds direct owner || mark=
case $mark in '' | *[!0-9a-f]*) echo "clankerbox: no mark to end" >&2; exit 2 ;; esac
case $seconds in '' | *[!0-9]*) echo "clankerbox: no deadline for the end of $mark" >&2; exit 2 ;; esac
ends=$(($(date +%s) + seconds))
word="CLANKERBOX_EXEC=$mark"
records="${CLANKERBOX_ROOT-}/var/run/clankerbox-ended"
if [ -z "$owner" ]; then
  mkdir -p "$records" && : >"$records/$mark" || echo "clankerbox: couldn't record that $mark ended, so a command of it that begins later runs" >&2
  find "$records" -type f -mmin +60 -exec rm -f {} + 2>/dev/null || true
fi
program='
function add(pid, ppid, start, state) {
  rows++
  if (state ~ /^[ZX]/ || pid == 1 || pid == self || pid == owner) return
  n++; P[n] = pid; PP[pid] = ppid; ST[pid] = start
}
function stated() {
  if (spid != "" && match(stat, /\) [^)]*$/)) {
    split(substr(stat, RSTART + 2), s, " ")
    add(spid, s[2], s[20], s[1])
  }
}
NR == 1 { word = $0; next }
part == 0 && $0 == "." { part = 1; next }
part == 0 { if (NF == 3) { H[$1] = $2; F[$1] = $3 }; next }
proc && part == 1 && $0 == "." { part = 2; next }
proc && part == 1 { split($0, p, "/"); M[p[3]] = 1; next }
proc && part == 2 && match($0, /^\/proc\/[0-9]+\/stat:/) {
  pid = substr($0, 7, RLENGTH - 12); line = substr($0, RLENGTH + 1)
  if (pid == spid) stat = stat "\n" line; else { stated(); spid = pid; stat = line }
  next
}
proc && part == 2 { next }
part == 1 { if (index(" " $0 " ", " " word " ")) M[$1] = 1; add($1, $2, $3 $4 $5 $6 $7, $8) }
END {
  stated()
  if (rows == 0) { print "unlisted"; exit }
  for (grown = 1; grown;) {
    grown = 0
    for (i = 1; i <= n; i++) {
      pid = P[i]
      if (!(pid in K) && ((pid == direct && PP[pid] == owner) || (pid in M) || ((pid in H) && H[pid] == ST[pid]) || (PP[pid] in K))) { K[pid] = 1; grown = 1 }
    }
  }
  for (i = 1; i <= n; i++) {
    pid = P[i]
    if (!(pid in K)) continue
    count++
    if (PP[pid] in K) C[PP[pid]] = C[PP[pid]] " " pid; else O[++o] = pid
  }
  for (q = 1; q <= o; q++) { placed[O[q]] = 1; if (O[q] in C) { m = split(C[O[q]], c, " "); for (j = 1; j <= m; j++) if (!(c[j] in placed)) { placed[c[j]] = 1; O[++o] = c[j] } } }
  for (i = 1; i <= n; i++) if ((P[i] in K) && !(P[i] in placed)) O[++o] = P[i]
  for (q = 1; q <= o; q++) {
    pid = O[q]
    sent = ((pid in H) && H[pid] == ST[pid]) ? F[pid] : "-"
    if (!index(sent, signal)) { fresh = fresh " " pid; sent = sent signal }
    all = all " " pid; R[q] = pid " " ST[pid] " " sent
  }
  printf "%d\n%s\n%s\n", count, fresh, all
  for (q = 1; q <= o; q++) print R[q]
}
'
held=
found=
all=
count=0
release() {
  [ -z "$found" ] || { kill -s KILL $found; kill -s CONT $found; } 2>/dev/null
  echo "clankerbox: $1" >&2
  exit 1
}
trap 'release "its end was cut short, with $count processes of the command running at its last listing"' HUP INT TERM
trap '' PIPE
if [ -r /proc/self/stat ]; then proc=1; else proc=0; fi
round() {
  [ "$(date +%s)" -lt "$ends" ] || release "$count processes of the command still ran at its last listing when its end's ${seconds}s ran out"
  listed=$(
    { printf '%s\n%s\n.\n' "$word" "$held"
      if [ "$proc" = 1 ]; then
        { printf '%s/cmdline\n' /proc/[0-9]*; printf '%s/environ\n' /proc/[0-9]*; } | xargs grep -ls -e "CLANKERBOX_EXEC[=]$mark"
        echo .
        printf '%s/stat\n' /proc/[0-9]* | LC_ALL=C xargs grep -Hs -e ''
      else
        ps -axEww -o pid=,ppid=,lstart=,state=,command=
      fi
    } | awk -v signal="$1" -v self="$$" -v owner="$owner" -v direct="$direct" -v proc="$proc" "$program"
  )
  count=$(printf '%s\n' "$listed" | awk 'NR == 1')
  case $count in '' | *[!0-9]*) release "couldn't list the guest's processes, with /proc or ps, and awk" ;; esac
  fresh=$(printf '%s\n' "$listed" | awk 'NR == 2')
  found=$(printf '%s\n' "$listed" | awk 'NR == 3')
  held=$(printf '%s\n' "$listed" | awk 'NR > 3')
}
alive() {
  if [ "$proc" = 1 ]; then
    { IFS= read -r stat <"/proc/$1/stat"; } 2>/dev/null || return 1
    case ${stat##*) } in Z* | X*) return 1 ;; esac
  else
    kill -0 "$1" 2>/dev/null || return 1
  fi
}
ended() {
  [ -n "$owner" ] || rm -f "$records/$mark"
  exit 0
}
termed() {
  round T
  [ "$count" -gt 0 ] || ended
  [ -z "$fresh" ] || kill -s TERM $fresh 2>/dev/null
  all=$found termed=$count
}
round T
[ "$count" -gt 0 ] || exit 0
[ -z "$fresh" ] || kill -s TERM $fresh 2>/dev/null
all=$found termed=$count
graced=$(($(date +%s) + 5))
[ "$graced" -lt "$ends" ] || graced=$ends
if sleep 0.2 2>/dev/null; then tick=0.2 every=2; else tick=1 every=1; fi
ticks=0
while [ "$(date +%s)" -le "$graced" ]; do
  live=
  for pid in $all; do alive "$pid" && live=1 && break; done
  ticks=$((ticks + 1))
  if [ -z "$live" ]; then
    termed
  elif [ $((ticks % every)) -eq 0 ]; then
    round L
    [ "$count" -le $((termed + 32)) ] || break
  fi
  sleep "$tick"
done
while :; do
  round S
  [ "$count" -gt 0 ] || ended
  if [ -n "$fresh" ]; then
    kill -s STOP $fresh 2>/dev/null
  else
    kill -s KILL $found 2>/dev/null
    sleep "$tick"
  fi
done
