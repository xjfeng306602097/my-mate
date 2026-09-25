#!/bin/sh
set -eu

# Targets are resolved by the manager before this namespace exists. Do not
# allow DNS: Docker's embedded resolver would otherwise be an egress path.
: "${MY_MATE_EGRESS_TCP_TARGETS:?missing pinned TCP targets}"

iptables -F OUTPUT
iptables -P OUTPUT DROP
iptables -A OUTPUT -d 127.0.0.11 -j REJECT
iptables -A OUTPUT -d 127.0.0.1 -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
ip6tables -F OUTPUT
ip6tables -P OUTPUT DROP
ip6tables -A OUTPUT -d ::1 -j ACCEPT
ip6tables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT

for target in $MY_MATE_EGRESS_TCP_TARGETS; do
  family=${target%%|*}
  rest=${target#*|}
  ip=${rest%%|*}
  port=${rest##*|}
  case "$family|$ip|$port" in
    4\|*\|*) iptables -A OUTPUT -p tcp -d "$ip" --dport "$port" -j ACCEPT ;;
    6\|*\|*) ip6tables -A OUTPUT -p tcp -d "$ip" --dport "$port" -j ACCEPT ;;
    *) exit 64 ;;
  esac
done

exec sleep infinity
