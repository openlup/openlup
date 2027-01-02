- Corrected the factory and configuration type names shown by `recipe show` and
  `recipe plan` for `payments/stripe`, `tax/stripe` and `communications/resend`.
  The mail entry now exports `ResendTransportOptions` for the existing transport input.
  Run the plan again with `--env test` to see the required host inputs.
  The starter uses a separate test sender. The transport alone cannot enable mail.
