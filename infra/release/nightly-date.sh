# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash

# Nightly tags carry a Gregorian calendar date as eight UTC digits.
valid_nightly_date() {
  [[ $1 =~ ^[1-9][0-9]{7}$ ]] || return 1
  local year=$((10#${1:0:4})) month=$((10#${1:4:2})) day=$((10#${1:6:2})) days
  case $month in
    2)
      days=28
      if ((year % 4 == 0 && (year % 100 != 0 || year % 400 == 0))); then days=29; fi
      ;;
    4|6|9|11) days=30 ;;
    1|3|5|7|8|10|12) days=31 ;;
    *) return 1 ;;
  esac
  ((day >= 1 && day <= days))
}
