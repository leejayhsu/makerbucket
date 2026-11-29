use std::cmp::Ordering;

pub fn compare(left: &str, right: &str) -> Ordering {
    let (mut left, mut right) = (left.as_bytes(), right.as_bytes());
    while let (Some((&a, left_tail)), Some((&b, right_tail))) =
        (left.split_first(), right.split_first())
    {
        let order = if a.is_ascii_digit() && b.is_ascii_digit() {
            let (left_digits, left_tail) = take_number(left);
            let (right_digits, right_tail) = take_number(right);
            (left, right) = (left_tail, right_tail);
            // Compare significant digit counts, then digits, without parsing an integer.
            left_digits
                .len()
                .cmp(&right_digits.len())
                .then_with(|| left_digits.cmp(right_digits))
        } else {
            (left, right) = (left_tail, right_tail);
            // Like SQLite NOCASE, fold only ASCII letters and preserve byte order otherwise.
            a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase())
        };
        if order != Ordering::Equal {
            return order;
        }
    }
    left.len().cmp(&right.len())
}

fn take_number(bytes: &[u8]) -> (&[u8], &[u8]) {
    let end = bytes
        .iter()
        .position(|byte| !byte.is_ascii_digit())
        .unwrap_or(bytes.len());
    let (digits, tail) = bytes.split_at(end);
    let significant = digits
        .iter()
        .position(|&digit| digit != b'0')
        .unwrap_or(digits.len());
    (&digits[significant..], tail)
}

#[cfg(test)]
mod tests {
    use super::compare;
    use std::cmp::Ordering::{Equal, Greater, Less};

    #[test]
    fn name_comparison_preserves_text_order_and_compares_digit_runs_by_value() {
        for (left, right) in [
            ("", "A"),
            ("Part", "part0"),
            ("Part!", "part0"),
            ("Part099", "partA"),
            ("partZ", "partÉ"),
            ("Part 2", "part 10"),
            ("Part 002 x3", "part 2 x11"),
            ("Part 002 a", "part 2 b"),
            (
                "Part 9999999999999999999999999999999999999999",
                "Part 10000000000000000000000000000000000000000",
            ),
            (
                "Part 10000000000000000000000000000000000000001",
                "Part 10000000000000000000000000000000000000002",
            ),
        ] {
            assert_eq!(compare(left, right), Less, "{left:?} vs {right:?}");
            assert_eq!(compare(right, left), Greater, "{right:?} vs {left:?}");
        }
        assert_eq!(compare("Part É 002 x000", "part É 2 X0"), Equal);
    }
}
