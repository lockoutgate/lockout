// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

library MintWindow {
    uint256 private constant DAY = 1 days;

    function _startOfYear(uint256 year) private pure returns (uint256) {
        uint256 previous = year - 1;
        return (365 * (year - 1970) + previous / 4 - previous / 100 + previous / 400 - 477) * DAY;
    }

    function _lastSunday(uint256 finalDay) private pure returns (uint256) {
        return finalDay - ((finalDay / DAY + 4) % 7) * DAY + 1 hours;
    }

    function transitions(uint256 year) internal pure returns (uint256 starts, uint256 ends) {
        bool leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
        uint256 first = _startOfYear(year);
        uint256 leapDay = leap ? DAY : 0;
        return (_lastSunday(first + 89 * DAY + leapDay), _lastSunday(first + 303 * DAY + leapDay));
    }

    function _offset(uint256 ts) private pure returns (uint256) {
        uint256 cycles = ts / (146097 days);
        uint256 year = 1970 + cycles * 400 + (ts % (146097 days)) / 365 days;
        if (_startOfYear(year) > ts) --year;
        (uint256 starts, uint256 ends) = transitions(year);
        return ts >= starts && ts < ends ? 2 hours : 1 hours;
    }

    function _outside(uint256 local, uint256 weekday) private pure returns (bool) {
        if (weekday == 0) return true;
        uint256 second = local % DAY;
        return (weekday == 1 && second < 2 hours) || (weekday == 6 && second >= 2 hours);
    }

    function isOutside(uint256 ts) internal pure returns (bool) {
        uint256 local = ts + _offset(ts);
        return _outside(local, (local / DAY + 4) % 7);
    }

    function status(uint256 ts) internal pure returns (bool outside, uint256 nextFlip) {
        uint256 local = ts + _offset(ts);
        uint256 day = local / DAY;
        uint256 weekday = (day + 4) % 7;
        uint256 open = (day + ((8 - weekday) % 7)) * DAY + 2 hours;
        uint256 close = (day + ((13 - weekday) % 7)) * DAY + 2 hours;
        outside = _outside(local, weekday);
        uint256 boundary = outside ? open : close;
        uint256 candidate = boundary - 1 hours;
        nextFlip = boundary - _offset(candidate);
    }
}
