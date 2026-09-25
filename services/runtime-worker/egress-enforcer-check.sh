#!/bin/sh
set -eu

iptables -S OUTPUT | grep -qx -- "-P OUTPUT DROP"
ip6tables -S OUTPUT | grep -qx -- "-P OUTPUT DROP"
iptables -C OUTPUT -d 127.0.0.11 -j REJECT
iptables -C OUTPUT -d 127.0.0.1 -j ACCEPT
ip6tables -C OUTPUT -d ::1 -j ACCEPT

for target in ${MY_MATE_EGRESS_TCP_TARGETS:?missing pinned TCP targets}; do
  family=${target%%|*}
  rest=${target#*|}
  ip=${rest%%|*}
  port=${rest##*|}
  case "$family|$ip|$port" in
    4\|*\|*) iptables -C OUTPUT -p tcp -d "$ip" --dport "$port" -j ACCEPT ;;
    6\|*\|*) ip6tables -C OUTPUT -p tcp -d "$ip" --dport "$port" -j ACCEPT ;;
    *) exit 64 ;;
  esac
done
